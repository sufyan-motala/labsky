"""labsky-feed core: turn Hermes hook calls into short, sanitized labsky events and ship them in the background.

Standard library only and no Hermes imports at module level, so the unit tests load this file on its own.

Privacy model (the output goes on a wall screen in a shared house):
  * The text of every event is built from the PHRASES table below plus a few *fields* that are each checked
    against a strict pattern (a domain, a skill name, a cron job name, a host label from labsky itself, a count).
    Message content, tool arguments, file contents, URLs with paths or queries are never copied into an event.
  * Tool arguments are only *read locally* to pick a labsky entity id for the beam target; only that id is sent.

Never slow the agent: hooks do a little string work and append to a bounded deque. One daemon thread batches,
POSTs with a 2 s timeout, swallows every error and backs off while the server is unreachable.
"""
from __future__ import annotations

import ipaddress
import json
import os
import re
import shlex
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import deque
from typing import Any, Callable, Optional

# --------------------------------------------------------------------------------------------------------------
# What the wall shows. Edit freely.
#
# Key: a tool name, or a prefix ending in "*" (longest prefix wins). "tool:variant" keys are picked by the
# extractors below (e.g. "web_extract:many"). Value: the phrase, or None to send nothing for that tool.
# "[ ... ]" is an optional part, kept only when every {field} inside it is known and passed the safety checks.
# Fields: {host} labsky host label, {domain} bare hostname, {n} a count, {name} skill name, {job} cron job name,
# {platform} hermes platform, {tool} a tool name.
# --------------------------------------------------------------------------------------------------------------
PHRASES: dict[str, Optional[str]] = {
    "terminal": "ran a shell command[ on {host}]",
    "terminal:git": "ran git",
    "terminal:docker": "ran docker",
    "terminal:build": "ran a build or tests",
    "terminal:python": "ran a Python script",
    "terminal:http": "made an HTTP request",
    "terminal:files": "inspected files",
    "terminal:hermes": "ran hermes",
    "terminal:service": "managed a service",
    "terminal:wait": "waited",
    "process_manage": "checked a background job",
    "execute_code": "ran some code",
    "read_file": "read a file",
    "write_file": "wrote a file",
    "patch": "edited a file",
    "search_files": "searched files",
    "web_search": "searched the web",
    "web_extract": "read a web page[ ({domain})]",
    "web_extract:many": "read {n} web pages",
    "browser_*": "browsed {domain}",
    "browser:plain": "used the browser",
    "computer_use": "used the desktop",
    "vision_analyze": "looked at an image",
    "video_analyze": "watched a video",
    "image_generate": "generated an image",
    "video_generate": "generated a video",
    "text_to_speech": "spoke",
    "delegate_task": "spawned {n} subagents",
    "delegate_task:one": "spawned a subagent",
    "delegate_task:steer": "steered a subagent",
    "delegate_task:stop": "stopped a subagent",
    "delegate_task:continue": "resumed a subagent",
    "delegate_task:list": None,
    "skill_view": "loaded skill[ {name}]",
    "skills_list": "browsed skills",
    "skill_manage": "updated a skill",
    "memory": "updated memory",
    "memory:read": "recalled memory",
    "honcho_*": "recalled memory",
    "honcho_conclude": "updated memory",
    "honcho_profile": "updated memory",
    "honcho_session_id": None,
    "session_search": "searched past conversations",
    "ha_*": "checked the house",
    "ha_call_service": "controlled a device",
    "garmin_*": "checked health data",
    "cronjob_manage": "managed cron jobs",
    "cronjob": "managed cron jobs",
    "send_message": "sent a message",
    "react_to_message": "reacted to a message",
    "clarify": "asked a question",
    "tool_search": "looked up tools",
    "tool_describe": None,
    "todo_list": None,
    # lifecycle (not tools)
    "@session_start": "session started[ ({platform})]",
    "@session_end": "replied[ ({platform})]",
    "@session_interrupted": "stopped[ ({platform})]",
    "@session_failed": "turn failed[ ({platform})]",
    "@cron_start": "cron job[ {job}] started",
    "@cron_end": "cron job[ {job}] finished",
    "@cron_failed": "cron job[ {job}] failed",
    "@subagent_done": "a subagent finished",
    "@subagent_failed": "a subagent failed",
    "@tool_failed": "tool {tool} failed",
    "@unknown_tool": "used {tool}",
    "@connector": "used {tool}",
}

# Show the bare site name for web_extract / browser tools ("read a web page (example.com)"). Set False if even
# the site is too much for your wall (a bank or clinic domain says something on its own).
SHOW_DOMAINS = True

# Tools whose arguments may be scanned (locally) for a labsky entity label to aim the beam at. Personal tools
# (memory, messages, email, health, search history) are left out so a private sentence mentioning "plex" never
# moves the camera.
TARGET_TOOLS = {"terminal", "process_manage", "execute_code", "read_file", "write_file", "patch", "search_files",
                "web_extract", "browser_*", "ha_*", "delegate_task"}

# Entity kinds that can be targets, most specific first.
TARGET_KINDS = ("service", "stack", "host")

# Labels too generic to mean one body in the sky.
GENERIC_WORDS = {
    "server", "servers", "host", "hosts", "docker", "data", "media", "backup", "backups", "app", "apps", "web",
    "api", "home", "test", "tests", "main", "default", "system", "network", "storage", "cache", "config", "local",
    "localhost", "proxy", "database", "admin", "user", "users", "root", "tmp", "temp", "log", "logs", "www",
    "http", "https", "dns", "vpn", "core", "gateway", "monitor", "monitoring", "stack", "stacks", "service",
    "services", "cron", "agent", "assistant", "file", "files", "node", "nodes", "worker", "workers", "mail",
    "auth", "share", "shares", "disk", "disks", "cpu", "memory", "update", "updates", "backend", "frontend",
    "the", "and", "for", "all", "new", "old", "dev", "prod", "run", "bin", "opt", "var", "etc", "usr", "mnt",
    "true", "false", "null", "none", "status", "start", "stop", "restart", "tools", "utils", "common", "shared",
    "public", "private", "internal", "external", "remote", "client", "clients", "game", "games", "tv", "movies",
    "music", "photos", "books", "downloads", "download", "ai", "llm", "infra", "misc", "other",
}

QUEUE_MAX = 200          # pending events; the oldest drop first
BATCH_MAX = 20           # events per POST (server allows 50)
FLUSH_S = 1.0            # worker wake interval
HTTP_TIMEOUT_S = 2.0
MAX_AGE_S = 30.0         # activity older than this is stale; drop it instead of replaying it
COALESCE_S = 3.0         # identical consecutive lines inside this window collapse into one
RATE_PER_S = 4.0         # cap on lines per second (warn lines bypass); a swarm of subagents talks a lot
RATE_BURST = 8.0
SNAPSHOT_TTL_S = 300.0   # entity labels cache
AGENT_TTL_S = 120.0      # a subagent body fades this long after its last sign of life
AGENT_REFRESH_S = 15.0   # keep-alive posts for a busy subagent are at most this often
AGENT_LINGER_S = 8.0     # a finished subagent stays visible this long, so its report-back beam can be seen
CONFIG_TTL_S = 30.0      # re-read env / .env this often (lets you enable without a restart)
BACKOFF_MAX_S = 60.0
SCAN_MAX_CHARS = 8000    # how much argument text the target matcher looks at
SNAPSHOT_MAX_BYTES = 8 * 1024 * 1024

# --------------------------------------------------------------------------------------------------------------
# Field safety
# --------------------------------------------------------------------------------------------------------------
_FIELD_PATTERNS = {
    "host": re.compile(r"^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$"),
    "domain": re.compile(r"^(?=.{1,80}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$"),
    "name": re.compile(r"^[A-Za-z0-9][A-Za-z0-9:_.-]{0,63}$"),
    "job": re.compile(r"^[A-Za-z0-9][A-Za-z0-9 _.:-]{0,47}$"),
    "platform": re.compile(r"^[a-z0-9][a-z0-9_-]{0,23}$"),
    "tool": re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,47}$"),
    "n": re.compile(r"^[1-9][0-9]{0,2}$"),
}
_SECRET_PREFIX = re.compile(r"(?i)(^|[^a-z0-9])(sk-|sk_|ghp_|gho_|ghs_|github_pat_|xox[abpr]-|akia|eyj|glpat-|"
                            r"hf_|npm_|pat_|bearer|token|passw|secret|apikey|api_key)")
_CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f\u2028\u2029]")


def looks_secret(value: str) -> bool:
    """Heuristic: a field that looks like a credential or random id is dropped, even if it matched its pattern."""
    if _SECRET_PREFIX.search(value):
        return True
    for run in re.findall(r"[A-Za-z0-9_+/=]{16,}", value):
        if re.search(r"[0-9]", run) and re.search(r"[A-Za-z]", run):
            return True
    if re.search(r"[0-9a-fA-F]{12,}", value):
        return True
    return False


def safe_field(kind: str, value: Any) -> Optional[str]:
    if value is None or isinstance(value, bool):
        return None
    s = str(value).strip()
    pat = _FIELD_PATTERNS.get(kind)
    if not s or pat is None or not pat.match(s):
        return None
    if kind != "n" and looks_secret(s):
        return None
    return s


_OPTIONAL = re.compile(r"\[([^\[\]]*)\]")
_PLACEHOLDER = re.compile(r"\{([a-z]+)\}")


def render(template: Optional[str], fields: dict[str, Any]) -> Optional[str]:
    """Fill a PHRASES template. Optional [..] parts with a missing/unsafe field are dropped; a missing field in
    a required part drops the whole line. Every field passes safe_field()."""
    if not template:
        return None
    clean = {k: v for k, v in ((k, safe_field(k, v)) for k, v in fields.items()) if v is not None}

    def opt(m: re.Match) -> str:
        part = m.group(1)
        return part if all(n in clean for n in _PLACEHOLDER.findall(part)) else ""

    text = _OPTIONAL.sub(opt, template)
    names = _PLACEHOLDER.findall(text)
    if any(n not in clean for n in names):
        return None
    text = _PLACEHOLDER.sub(lambda m: clean[m.group(1)], text)
    text = _CONTROL.sub(" ", text)
    text = re.sub(r"\s+", " ", text).strip()
    return text[:120] or None


def lookup(key: str) -> tuple[bool, Optional[str]]:
    """(found, template) for a tool or variant key: exact key, then the longest matching "prefix*" key."""
    if key in PHRASES:
        return True, PHRASES[key]
    best = None
    for k in PHRASES:
        if k.endswith("*") and key.startswith(k[:-1]) and (best is None or len(k) > len(best)):
            best = k
    if best is not None:
        return True, PHRASES[best]
    return False, None


def _in_set(name: str, names: set[str]) -> bool:
    return name in names or any(n.endswith("*") and name.startswith(n[:-1]) for n in names)


# --------------------------------------------------------------------------------------------------------------
# Extractors: tool args -> (variant, fields). They only ever produce values that safe_field() re-checks.
# --------------------------------------------------------------------------------------------------------------
_URL_RE = re.compile(r"https?://[^\s'\"<>()\\]+", re.I)


def domain_of(url: Any) -> Optional[str]:
    if not SHOW_DOMAINS or not isinstance(url, str):
        return None
    try:
        host = urllib.parse.urlsplit(url.strip()).hostname
    except Exception:
        return None
    if not host:
        return None
    host = host.lower().rstrip(".")
    if host.startswith("www."):
        host = host[4:]
    if _is_lan_host(host):
        return None
    return safe_field("domain", host)


# Names that only mean something on a home network: a LAN address or a .lan/.local name says which machine, not which site.
LAN_SUFFIXES = (".lan", ".local", ".localdomain", ".home", ".home.arpa", ".internal", ".intranet", ".corp", ".private")


def _is_lan_host(host: str) -> bool:
    try:
        ipaddress.ip_address(host.strip("[]"))
        return True  # any IP literal (urlsplit already strips IPv6 brackets)
    except ValueError:
        pass
    return host == "localhost" or host.endswith(LAN_SUFFIXES)


def _first_url(args: dict) -> Optional[str]:
    for key in ("url", "urls", "start_url", "href"):
        v = args.get(key)
        if isinstance(v, list) and v:
            v = v[0]
        if isinstance(v, str) and v:
            return v
    for s in _strings(args, limit=4000):
        m = _URL_RE.search(s)
        if m:
            return m.group(0)
    return None


def _strings(obj: Any, limit: int = SCAN_MAX_CHARS) -> list[str]:
    """String values of a JSON-ish structure (keys excluded), capped at `limit` chars total."""
    out: list[str] = []
    budget = [limit]

    def walk(o: Any, depth: int) -> None:
        if budget[0] <= 0 or depth > 6:
            return
        if isinstance(o, str):
            s = o[: budget[0]]
            budget[0] -= len(s)
            out.append(s)
        elif isinstance(o, dict):
            for v in o.values():
                walk(v, depth + 1)
        elif isinstance(o, (list, tuple)):
            for v in o:
                walk(v, depth + 1)

    walk(obj, 0)
    return out


_SSH_OPTS_WITH_ARG = set("bcDEeFIiJLlmOopQRSWw")


def ssh_host(command: Any) -> Optional[str]:
    """The host token of `ssh [opts] [user@]host ...` (raw, for local matching only), else None."""
    if not isinstance(command, str):
        return None
    cmd = command.strip()
    if not re.match(r"^ssh\s", cmd):
        return None
    try:
        toks = shlex.split(cmd[:500])
    except ValueError:
        toks = cmd[:500].split()
    i = 1
    while i < len(toks):
        t = toks[i]
        if t == "--":
            i += 1
            break
        if t.startswith("-") and len(t) >= 2:
            if t[-1] in _SSH_OPTS_WITH_ARG and len(t) == 2:
                i += 2
            else:
                i += 1
            continue
        break
    if i >= len(toks):
        return None
    host = toks[i].rsplit("@", 1)[-1]
    if host.startswith("ssh://"):
        host = domain_of(host) or ""
    return host.split(":")[0].lower() or None


# First word of a shell command -> phrase variant. Only this whitelisted word ever decides the phrase: arguments,
# paths and everything else stay local, and an unknown word falls back to the plain "ran a shell command".
SHELL_CLASSES = {
    "git": "git", "gh": "git", "docker": "docker", "docker-compose": "docker",
    "npm": "build", "npx": "build", "pnpm": "build", "yarn": "build", "node": "build", "pytest": "build", "make": "build",
    "python": "python", "python3": "python", "curl": "http", "wget": "http",
    "ls": "files", "cat": "files", "head": "files", "tail": "files", "grep": "files", "rg": "files", "find": "files",
    "sed": "files", "wc": "files", "hermes": "hermes", "systemctl": "service", "sleep": "wait",
}
_SHELL_PREFIX = re.compile(r"^(?:cd\s+\S+\s*(?:&&|;)\s*|sudo\s+|time\s+|(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+))+")


def shell_class(command: Any) -> Optional[str]:
    """Phrase variant for a shell command, from its first word only (after `cd x &&`, sudo, env assignments)."""
    if not isinstance(command, str):
        return None
    cmd = _SHELL_PREFIX.sub("", command.strip()[:500])
    m = re.match(r"([A-Za-z][A-Za-z0-9_.-]*)", cmd.rsplit("/", 1)[-1] if re.match(r"\S*/", cmd) else cmd)
    return SHELL_CLASSES.get(m.group(1).lower()) if m else None


VAULT_PATH_RE = re.compile(r"/vault/((?:[\w .+@-]+/)*[\w .+@-]+\.md)(?![\w.])")
VAULT_FILE_TOOLS = {"read_file", "write_file", "patch"}


def vault_target(tool: str, args: dict, index: "TargetIndex") -> Optional[str]:
    """Entity id of the vault note (or folder, for a search) a file tool touches. Local path math only: the path
    never leaves; excluded or unmounted notes are not in the graph, so they get no beam."""
    if not index.vault_ids:
        return None
    if tool == "terminal":   # the vault is read through the shell (read_file refuses it): first note path in the command
        cmd = args.get("command")
        for m in VAULT_PATH_RE.finditer(cmd if isinstance(cmd, str) else ""):
            hit = f"vault:note:{m.group(1)}"
            if hit in index.vault_ids:
                return hit
        return None
    if not (tool in VAULT_FILE_TOOLS or tool == "search_files"):
        return None
    path = args.get("path")
    if not isinstance(path, str) or "/vault/" not in path + "/":
        return None
    rel = (path + "/").split("/vault/", 1)[1].rstrip("/")
    if not rel or ".." in rel.split("/"):
        return None
    if tool == "search_files":
        top = f"vault:dir:{rel.split('/')[0]}"
        return top if top in index.vault_ids else None
    note = f"vault:note:{rel}"
    return note if note in index.vault_ids else None


def extract(tool: str, args: dict, index: "TargetIndex") -> tuple[str, dict[str, Any], Optional[str]]:
    """(phrase key, fields, forced target id) for a tool call."""
    vt = vault_target(tool, args, index)
    if vt:
        return tool, {}, vt
    if tool == "terminal":
        h = ssh_host(args.get("command"))
        if h:
            hit = index.host(h)
            if hit:
                return tool, {"host": hit[1]}, hit[0]
        cls = shell_class(args.get("command"))
        return (f"terminal:{cls}" if cls else tool), {}, None
    if tool == "web_extract":
        urls = args.get("urls")
        if isinstance(urls, str):
            urls = [urls]
        if not isinstance(urls, list):
            urls = [args.get("url")] if args.get("url") else []
        if len(urls) > 1:
            return "web_extract:many", {"n": len(urls)}, None
        return tool, {"domain": domain_of(urls[0]) if urls else None}, None
    if tool.startswith("browser_"):
        domain = domain_of(_first_url(args))
        return (tool, {"domain": domain}, None) if domain else ("browser:plain", {}, None)
    if tool == "delegate_task":
        action = str(args.get("action") or "spawn")
        if action != "spawn":
            return f"delegate_task:{action}", {}, None
        tasks = args.get("tasks")
        n = len(tasks) if isinstance(tasks, list) and tasks else 1
        return ("delegate_task:one", {}, None) if n == 1 else (tool, {"n": n}, None)
    if tool == "skill_view":
        return tool, {"name": args.get("name")}, None
    if tool == "memory":
        action = str(args.get("action") or "").lower()
        if action in ("read", "get", "list", "search", "view", "recall"):
            return "memory:read", {}, None
        return tool, {}, None
    return tool, {}, None


# --------------------------------------------------------------------------------------------------------------
# Target matching against labsky entity labels
# --------------------------------------------------------------------------------------------------------------
class TargetIndex:
    """Label/key terms of service, stack and host entities -> entity id; one compiled whole-word regex."""

    def __init__(self, entities: Optional[list] = None, actor: str = ""):
        self.terms: dict[str, tuple[int, str, str]] = {}   # term -> (rank, id, label)
        self.hosts: dict[str, tuple[str, str]] = {}        # term -> (id, label)
        self.ranks: dict[str, int] = {}                     # id -> rank
        self.labels: dict[str, str] = {}                    # id -> label
        self.vault_ids: set[str] = set()                    # vault note/folder entities: aimed at by file path only
        self.regex: Optional[re.Pattern] = None
        for e in entities or []:
            if not isinstance(e, dict):
                continue
            kind, eid, label = e.get("kind"), e.get("id"), e.get("label")
            if e.get("source") == "vault" and isinstance(eid, str):
                self.vault_ids.add(eid)   # a note called "Unraid" must not steal beams meant for the Unraid host
                continue
            if kind not in TARGET_KINDS or not isinstance(eid, str) or not eid or eid == actor:
                continue
            rank = TARGET_KINDS.index(kind)
            self.ranks[eid] = rank
            if isinstance(label, str):
                self.labels[eid] = label
            terms = set()
            if isinstance(label, str):
                terms.add(label.strip().lower())
            for k in e.get("keys") or []:
                if isinstance(k, str) and ":" in k:
                    prefix, _, val = k.partition(":")
                    if prefix in ("host", "svc", "app", "stack"):
                        terms.add(val.strip().lower())
            for t in terms:
                if not self._usable(t):
                    continue
                cur = self.terms.get(t)
                if cur is None or (rank, eid) < (cur[0], cur[1]):
                    self.terms[t] = (rank, eid, label if isinstance(label, str) else t)
                if kind == "host" and t not in self.hosts:
                    self.hosts[t] = (eid, label if isinstance(label, str) else t)
        if self.terms:
            alts = "|".join(re.escape(t) for t in sorted(self.terms, key=len, reverse=True))
            self.regex = re.compile(r"(?<![a-z0-9])(" + alts + r")(?![a-z0-9])")

    @staticmethod
    def _usable(t: str) -> bool:
        return len(t) >= 3 and len(t) <= 64 and t not in GENERIC_WORDS and not t.isdigit() and "\n" not in t

    def __len__(self) -> int:
        return len(self.terms)

    def rank(self, eid: str) -> int:
        return self.ranks.get(eid, len(TARGET_KINDS))

    def host(self, name: str) -> Optional[tuple[str, str]]:
        name = name.lower()
        hit = self.hosts.get(name) or self.hosts.get(name.split(".")[0])
        return hit

    def match(self, texts: list[str]) -> Optional[str]:
        """Most specific entity mentioned as a whole word: service > stack > host, then longer term, then first."""
        if self.regex is None:
            return None
        best = None
        pos = 0
        for s in texts:
            for m in self.regex.finditer(s.lower()):
                rank, eid, _ = self.terms[m.group(1)]
                key = (rank, -len(m.group(1)), pos + m.start())
                if best is None or key < best[0]:
                    best = (key, eid)
            pos += len(s) + 1
        return best[1] if best else None


# --------------------------------------------------------------------------------------------------------------
# Config
# --------------------------------------------------------------------------------------------------------------
def _hermes_home() -> str:
    try:
        mod = sys.modules.get("hermes_constants")  # profile-aware inside Hermes; never imported from a hook here
        if mod is not None:
            return str(mod.get_hermes_home())
    except Exception:
        pass
    try:
        return os.environ.get("HERMES_HOME") or os.path.expanduser("~/.hermes")
    except Exception:
        return ""


def _read_dotenv(path: str) -> dict[str, str]:
    """LABSKY_* lines of a .env file (nothing else is kept)."""
    out: dict[str, str] = {}
    try:
        with open(path, encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if line.startswith("export "):
                    line = line[7:].lstrip()
                if not line.startswith("LABSKY_") or "=" not in line:
                    continue
                k, _, v = line.partition("=")
                v = v.strip()
                if len(v) >= 2 and v[0] == v[-1] and v[0] in "'\"":
                    v = v[1:-1]
                else:
                    v = re.split(r"\s#", v, maxsplit=1)[0].rstrip()  # `KEY=value  # note`: the note is not the value
                out[k.strip()] = v
    except Exception:
        pass
    return out


class Config:
    def __init__(self, url: str = "", token: str = "", actor: str = "", source: str = "", enabled: bool = False,
                 profile_feed: bool = True):
        self.url, self.token, self.actor, self.source, self.enabled = url, token, actor, source, enabled
        self.profile_feed = profile_feed

    @classmethod
    def resolve(cls, getter: Callable[[str], Optional[str]]) -> "Config":
        def g(name: str) -> str:
            try:
                return (getter(name) or "").strip()
            except Exception:
                return ""

        if g("LABSKY_FEED").lower() in ("0", "false", "no", "off"):
            return cls()
        url, token = g("LABSKY_URL").rstrip("/"), g("LABSKY_EVENT_TOKEN")
        if not url or not token or not re.match(r"^https?://[^\s/]+", url):
            return cls()
        agent = g("LABSKY_AGENT") or "jarvis"
        agent = agent if re.match(r"^[A-Za-z0-9_.-]{1,40}$", agent) else "jarvis"
        actor = g("LABSKY_ACTOR") or f"agent:{agent}"
        profile_feed = g("LABSKY_PROFILE_FEED").lower() not in ("0", "false", "no", "off")
        return cls(url, token, actor[:200], agent[:40], True, profile_feed)


def default_getter() -> Callable[[str], Optional[str]]:
    """Hermes' profile-scoped secret lookup, then the process env, then $HERMES_HOME/.env (LABSKY_* only),
    so writing the vars into .env takes effect without restarting the gateway."""
    dotenv = _read_dotenv(os.path.join(_hermes_home(), ".env"))

    def get(name: str) -> Optional[str]:
        try:
            scope = sys.modules.get("agent.secret_scope")  # already loaded inside Hermes; importing it is slow
            v = scope.get_secret(name) if scope is not None else None
            if v:
                return v
        except Exception:
            pass
        return os.environ.get(name) or dotenv.get(name)

    return get


# --------------------------------------------------------------------------------------------------------------
# Feed: queue + worker
# --------------------------------------------------------------------------------------------------------------
class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Refuse every redirect: the 3xx surfaces as an HTTPError (a failed post), the Location is never requested."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


AGENT_STATES = ("idle", "working", "waiting")
STATE_REFRESH_S = 30.0  # re-send an unchanged working/waiting state this often (the server drops one it stops hearing)


class Feed:
    def __init__(self, config_getter: Optional[Callable[[], Config]] = None, clock: Callable[[], float] = time.monotonic,
                 start_thread: bool = True):
        self._config_getter = config_getter or (lambda: Config.resolve(default_getter()))
        self._clock = clock
        self._start_thread = start_thread
        self._lock = threading.Lock()
        self._queue: deque = deque(maxlen=QUEUE_MAX)
        self._wake = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._pid = os.getpid()
        self._cfg: Optional[Config] = None
        self._cfg_at = -1e9
        self._last: Optional[tuple] = None
        self._last_at = -1e9
        self._tokens = RATE_BURST
        self._tokens_at = clock()
        self.index = TargetIndex()
        self._index_at = -1e9
        self._backoff_until = 0.0
        self._backoff_s = 0.0
        self.child_sessions: deque = deque(maxlen=256)
        self._agent_ops: deque = deque(maxlen=64)
        self._state_ops: deque = deque(maxlen=16)   # {name, state}: only the latest few matter
        self._agent_seen: dict = {}
        self._state_seen: dict = {}      # agent name -> (state, when it was last sent)
        self._agents_supported = True    # flips off if the server answers 404 (older labsky, or events API off)
        self.session_agent: dict = {}    # child session id -> {name, actor, parent, label}
        self._sub_n = 0
        self._jobs_cache: tuple[float, dict] = (-1.0, {})
        self.stats = {"sent": 0, "failed_posts": 0, "dropped": 0}

    # ----- config -----
    def config(self) -> Config:
        now = self._clock()
        if self._cfg is None or now - self._cfg_at > CONFIG_TTL_S:
            try:
                self._cfg = self._config_getter()
            except Exception:
                self._cfg = Config()
            self._cfg_at = now
        return self._cfg

    # ----- producing -----
    def next_sub(self) -> int:
        self._sub_n = self._sub_n % 999 + 1
        return self._sub_n

    def register_agent(self, name: str, parent: Optional[str], label: Optional[str], ttl: float = AGENT_TTL_S) -> bool:
        """Ask labsky to draw (or refresh) a short-lived agent body. Keep-alives are rate limited; short TTLs (fade-outs) are not."""
        try:
            cfg = self.config()
            if not cfg.enabled or not self._agents_supported:
                return False
            now = self._clock()
            if ttl >= AGENT_REFRESH_S and now - self._agent_seen.get(name, -1e9) < AGENT_REFRESH_S:
                return False
            if len(self._agent_seen) > 512:
                self._agent_seen.clear()
            self._agent_seen[name] = now
            op = {"name": name, "ttl": ttl}
            if parent:
                op["parent"] = parent
            if label:
                op["label"] = label
            with self._lock:
                self._agent_ops.append(op)
            self._ensure_thread()
            return True
        except Exception:
            return False

    def set_state(self, actor: Optional[str], state: str) -> bool:
        """Tell labsky what an agent is doing: idle, working or waiting (for an approval). Repeats of the same state are
        refreshed at most every STATE_REFRESH_S (the server expires a state it is not told about again); a change is
        always sent. Never raises."""
        try:
            cfg = self.config()
            name = (actor or cfg.actor or "")[len("agent:"):] if str(actor or cfg.actor or "").startswith("agent:") else ""
            if not cfg.enabled or not self._agents_supported or state not in AGENT_STATES or not name:
                return False
            now = self._clock()
            prev = self._state_seen.get(name)
            if prev and prev[0] == state and (state == "idle" or now - prev[1] < STATE_REFRESH_S):
                return False
            if len(self._state_seen) > 512:
                self._state_seen.clear()
            self._state_seen[name] = (state, now)
            with self._lock:
                self._state_ops.append({"name": name, "state": state})
            self._ensure_thread()
            return True
        except Exception:
            return False

    def emit(self, text: Optional[str], level: str = "info", target: Optional[str] = None, actor: Optional[str] = None,
             tool: Optional[str] = None) -> bool:
        """Queue one line. Never raises, never blocks beyond a short lock."""
        try:
            if not text:
                return False
            cfg = self.config()
            if not cfg.enabled:
                return False
            now = self._clock()
            with self._lock:
                key = (text, level, target, actor)
                if self._last == key and now - self._last_at < COALESCE_S:
                    return False
                self._tokens = min(RATE_BURST, self._tokens + (now - self._tokens_at) * RATE_PER_S)
                self._tokens_at = now
                if level == "info":
                    if self._tokens < 1:
                        self.stats["dropped"] += 1
                        return False
                    self._tokens -= 1
                self._last, self._last_at = key, now
                ev = {"text": text, "source": cfg.source, "level": level, "actor": actor or cfg.actor}
                if target:
                    ev["target"] = target
                if tool:
                    ev["tool"] = tool
                if len(self._queue) == self._queue.maxlen:
                    self.stats["dropped"] += 1
                self._queue.append((now, ev))
            self._ensure_thread()
            return True
        except Exception:
            return False

    def _ensure_thread(self) -> None:
        if not self._start_thread:
            return
        pid = os.getpid()
        if self._thread is not None and self._thread.is_alive() and pid == self._pid:
            return
        with self._lock:
            if self._thread is not None and self._thread.is_alive() and pid == self._pid:
                return
            self._pid = pid
            self._thread = threading.Thread(target=self._run, name="labsky-feed", daemon=True)
            self._thread.start()

    # ----- consuming (worker thread) -----
    def _run(self) -> None:
        while True:
            try:
                self.step()
                self._wake.wait(FLUSH_S)
                self._wake.clear()
            except Exception:
                time.sleep(FLUSH_S)

    def step(self) -> None:
        """One worker iteration: refresh labels if stale, then send at most one batch. Public for tests."""
        # Config is resolved on hook threads only: they carry Hermes' profile secret scope, this thread does not.
        cfg = self._cfg
        if cfg is None or not cfg.enabled:
            return
        now = self._clock()
        if now < self._backoff_until:
            return
        idle = len(self.index) > 0 and now - self._last_at > SNAPSHOT_TTL_S  # nothing happening: do not poll
        if now - self._index_at > SNAPSHOT_TTL_S and not idle:
            self._index_at = now
            self.refresh_index(cfg)
        # Agent bodies first, so a beam to or from one finds it already in the sky.
        ops = []
        with self._lock:
            while self._agent_ops and len(ops) < 10:
                ops.append(self._agent_ops.popleft())
            while self._state_ops and len(ops) < 14:  # after the bodies: a state names an agent that must exist
                ops.append(self._state_ops.popleft())
        for op in ops:
            code = self._post_json(cfg, "/api/agents", op)
            if code == 404:
                self._agents_supported = False  # this labsky has no agents API: stop asking, keep sending lines
                break
            if code is None or code in (401, 429) or code >= 500 or 300 <= code < 400:
                # unreachable or refusing: one timeout per step, not one per queued op; drop the rest (they go
                # stale) and back off like a failed event POST
                with self._lock:
                    self._agent_ops.clear()
                    self._state_ops.clear()
                self._fail(now, code)
                return
        batch = []
        with self._lock:
            while self._queue and len(batch) < BATCH_MAX:
                at, ev = self._queue.popleft()
                if now - at <= MAX_AGE_S:
                    batch.append(ev)
        if not batch:
            return
        status = self._post(cfg, batch)
        if status is not None and 200 <= status < 300:
            self.stats["sent"] += len(batch)
            self._backoff_s = 0.0
        elif status == 400:
            self.stats["dropped"] += len(batch)  # malformed: retrying will not help
        else:
            # down, timeout, redirect, 401, 429, 5xx: drop this batch (live activity goes stale fast) and back off
            self._fail(now, status)

    def _fail(self, now: float, status: Optional[int]) -> None:
        self.stats["failed_posts"] += 1
        self._backoff_s = min(BACKOFF_MAX_S, max(2.0, self._backoff_s * 2))
        if status == 401:
            self._backoff_s = BACKOFF_MAX_S
        self._backoff_until = now + self._backoff_s
        self._index_at = min(self._index_at, now - SNAPSHOT_TTL_S + self._backoff_s)

    # labsky is on the LAN: no proxies. Never follow redirects: urllib would re-send the bearer token to whatever
    # host (or plain-http URL) the Location header names, and a POST turned into a GET loses the event anyway.
    _opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())

    def _post(self, cfg: Config, batch: list) -> Optional[int]:
        return self._post_json(cfg, "/api/events", batch)

    def _post_json(self, cfg: Config, path: str, body: Any) -> Optional[int]:
        req = urllib.request.Request(
            cfg.url + path, data=json.dumps(body).encode("utf-8"), method="POST",
            headers={"Authorization": "Bearer " + cfg.token, "Content-Type": "application/json"})
        try:
            with self._opener.open(req, timeout=HTTP_TIMEOUT_S) as res:
                return res.status
        except urllib.error.HTTPError as e:
            try:
                e.close()
            except Exception:
                pass
            return e.code
        except Exception:
            return None

    def refresh_index(self, cfg: Optional[Config] = None) -> bool:
        cfg = cfg or self._cfg
        if cfg is None or not cfg.enabled:
            return False
        try:
            req = urllib.request.Request(cfg.url + "/api/snapshot", headers={"Accept": "application/json"})
            with self._opener.open(req, timeout=HTTP_TIMEOUT_S) as res:
                body = res.read(SNAPSHOT_MAX_BYTES + 1)
            if len(body) > SNAPSHOT_MAX_BYTES:
                return False
            snap = json.loads(body.decode("utf-8"))
            self.index = TargetIndex(snap.get("entities") or [], actor=cfg.actor)
            return True
        except urllib.error.HTTPError as e:  # includes a refused redirect
            try:
                e.close()
            except Exception:
                pass
            return False
        except Exception:
            return False

    def pending(self) -> int:
        return len(self._queue)

    # ----- cron job names -----
    def cron_job_name(self, session_id: Any) -> Optional[str]:
        m = re.match(r"^cron_([A-Za-z0-9]+)_\d{8}_\d{6}", str(session_id or ""))
        if not m:
            return None
        path = os.path.join(_hermes_home(), "cron", "jobs.json")
        try:
            mtime = os.stat(path).st_mtime
            if mtime != self._jobs_cache[0]:
                with open(path, encoding="utf-8") as fh:
                    data = json.load(fh)
                jobs = data.get("jobs", []) if isinstance(data, dict) else data
                names = {str(j.get("id")): j.get("name") for j in jobs if isinstance(j, dict)}
                self._jobs_cache = (mtime, names)
            return self._jobs_cache[1].get(m.group(1))  # never the prompt; render() re-checks it
        except Exception:
            return None


# --------------------------------------------------------------------------------------------------------------
# Hook handlers
# --------------------------------------------------------------------------------------------------------------
def _unwrap(tool: str, args: Any) -> tuple[str, dict, Optional[str]]:
    """(effective tool name, args, connector app) for wrapped names: mcp__<server>__<tool>,
    connectors__<app>__<tool>, and the deferred tool_call bridge."""
    if not isinstance(args, dict):
        args = {}
    if tool == "tool_call":
        calls = args.get("calls")
        if isinstance(calls, list) and calls and isinstance(calls[0], dict):
            inner = calls[0]
            name = str(inner.get("name") or "")
            if name and name != "tool_call":
                return _unwrap(name, inner.get("arguments") if isinstance(inner.get("arguments"), dict) else {})
        return "tool_call", {}, None
    parts = tool.split("__")
    if len(parts) >= 3 and parts[0] == "connectors":
        return tool, args, parts[1]
    if len(parts) >= 3 and parts[0] == "mcp":
        return "__".join(parts[2:]), args, None
    return tool, args, None


TOOL_CLASSES = {
    "read": {"read_file", "search_files", "vision_analyze", "video_analyze", "process_manage", "session_search", "honcho_chat",
             "honcho_search", "honcho_profile", "skill_view", "skills_list", "todo_list", "ha_get_state", "ha_list_entities",
             "ha_list_services"},
    "write": {"write_file", "patch", "memory", "skill_manage", "honcho_conclude", "image_generate", "video_generate",
              "text_to_speech", "ha_call_service"},
    "net": {"web_search", "web_extract", "computer_use"},
    "shell": {"terminal", "execute_code"},
    "agent": {"delegate_task"},
}


def tool_class(tool_name: Any, args: Any = None) -> str:
    """Class of a tool call for the wall's pulse colour and run constellation: one of read/write/shell/net/agent/other.
    From the tool NAME (and, for terminal, the same whitelisted first-word class as the phrase); never arguments."""
    try:
        tool, _args, app = _unwrap(str(tool_name or ""), args)
        if app is not None:
            return "net"
        if tool.startswith("browser_"):
            return "net"
        if tool == "terminal":
            c = shell_class((args or {}).get("command")) if isinstance(args, dict) else None
            return {"http": "net", "files": "read"}.get(c or "", "shell")
        for cls, names in TOOL_CLASSES.items():
            if tool in names:
                return cls
    except Exception:
        pass
    return "other"


def phrase_for_tool(feed: Feed, tool_name: Any, args: Any) -> tuple[Optional[str], Optional[str]]:
    """(text, target id) for a tool call, or (None, None) when nothing should be sent."""
    tool, args, app = _unwrap(str(tool_name or ""), args)
    if app is not None:
        return render(PHRASES["@connector"], {"tool": app}), None
    key, fields, target = extract(tool, args, feed.index)
    found, template = lookup(key)
    if not found and key != tool:
        found, template = lookup(tool)
    if not found:
        return render(PHRASES["@unknown_tool"], {"tool": tool}) or "used a tool", None
    if template is None:
        return None, None
    text = render(template, fields)
    if text and _in_set(tool, TARGET_TOOLS) and len(feed.index) and target not in feed.index.vault_ids:
        hit = feed.index.match(_strings(args))
        if hit and (target is None or feed.index.rank(hit) < feed.index.rank(target)):
            target = hit
    return text, target


class Handlers:
    """The functions registered as Hermes hooks. Every one swallows all errors (observers must never break a turn)."""

    def __init__(self, feed: Feed):
        self.feed = feed

    def on_tool_start(self, tool_name: str = "", args: Any = None, session_id: Any = None, **_: Any) -> None:
        try:
            text, target = phrase_for_tool(self.feed, tool_name, args)
            sub = self.feed.session_agent.get(session_id) if session_id else None
            actor = None
            if sub:
                actor = sub["actor"]  # a subagent's own tool calls beam from its own body
                self.feed.register_agent(sub["name"], sub["parent"], sub["label"])
            self.feed.emit(text, "info", target, actor, tool_class(tool_name, args))
            self.feed.set_state(actor, "working")
            self._profile_call(tool_name, args, actor, done=False)
        except Exception:
            pass

    def post_tool_call(self, tool_name: str = "", args: Any = None, status: Any = None, session_id: Any = None, **_: Any) -> None:
        try:
            sub = self.feed.session_agent.get(session_id) if session_id else None
            self._profile_call(tool_name, args, sub["actor"] if sub else None, done=True, failed=(status == "error"))
            if status != "error":
                return
            tool, _a, app = _unwrap(str(tool_name or ""), args)
            self.feed.emit(render(PHRASES["@tool_failed"], {"tool": app or tool}) or "a tool failed", "warn", None,
                           sub["actor"] if sub else None)
        except Exception:
            pass

    def pre_llm_call(self, session_id: Any = None, **_: Any) -> None:
        try:
            sub = self.feed.session_agent.get(session_id) if session_id else None
            self.feed.set_state(sub["actor"] if sub else None, "working")
        except Exception:
            pass

    def post_llm_call(self, session_id: Any = None, **_: Any) -> None:
        try:
            sub = self.feed.session_agent.get(session_id) if session_id else None
            self.feed.set_state(sub["actor"] if sub else None, "idle")
        except Exception:
            pass

    # Approvals carry only a session key, never a command we would show: the main agent is the one that waits.
    def pre_approval_request(self, **_: Any) -> None:
        try:
            self.feed.set_state(None, "waiting")
            self.feed.emit("waiting for approval", "warn")
        except Exception:
            pass

    def post_approval_response(self, **_: Any) -> None:
        try:
            self.feed.set_state(None, "working")
        except Exception:
            pass

    def _profile_call(self, tool_name: Any, args: Any, actor: Optional[str], done: bool, failed: bool = False) -> None:
        """`hermes -p <profile> ...` in a terminal command is the main agent talking to another profile: draw that
        profile as a short-lived agent, beam the question to it, and its answer back. Only the profile name is used."""
        cfg = self.feed.config()
        if not cfg.enabled or str(tool_name or "").split("__")[-1] != "terminal" or not isinstance(args, dict):
            return
        profile = profile_called(str(args.get("command") or "")[:2000])
        if not profile or not getattr(cfg, "profile_feed", True):
            return
        if looks_secret(profile):
            return
        agent_id = "agent:" + profile.lower()
        me = actor or cfg.actor
        if not done:
            self.feed.register_agent(profile, me, profile, 180.0)
            self.feed.emit(f"asked {profile}", "info", agent_id, me)
        elif failed:
            self.feed.emit(f"{profile} failed", "warn", me, agent_id)
            self.feed.register_agent(profile, me, profile, AGENT_LINGER_S)
        else:
            self.feed.emit(f"{profile} answered", "info", me, agent_id)
            self.feed.register_agent(profile, me, profile, AGENT_LINGER_S)

    def _is_child(self, session_id: Any) -> bool:
        return bool(session_id) and session_id in self.feed.child_sessions

    def on_session_start(self, session_id: Any = None, platform: Any = None, **_: Any) -> None:
        try:
            if self._is_child(session_id):
                return
            if platform == "cron" or str(session_id or "").startswith("cron_"):
                job = self.feed.cron_job_name(session_id)
                self.feed.emit(render(PHRASES["@cron_start"], {"job": job}))
                return
            self.feed.emit(render(PHRASES["@session_start"], {"platform": platform}))
        except Exception:
            pass

    def on_session_end(self, session_id: Any = None, platform: Any = None, completed: Any = True,
                       failed: Any = False, interrupted: Any = False, **_: Any) -> None:
        try:
            if self._is_child(session_id):
                return
            if platform == "cron" or str(session_id or "").startswith("cron_"):
                job = self.feed.cron_job_name(session_id)
                key = "@cron_failed" if failed else "@cron_end"
                self.feed.emit(render(PHRASES[key], {"job": job}), "warn" if failed else "info")
                return
            if failed:
                self.feed.emit(render(PHRASES["@session_failed"], {"platform": platform}), "warn")
            elif interrupted:
                self.feed.emit(render(PHRASES["@session_interrupted"], {"platform": platform}))
            else:
                self.feed.emit(render(PHRASES["@session_end"], {"platform": platform}))
        except Exception:
            pass

    def subagent_start(self, child_session_id: Any = None, parent_session_id: Any = None, child_role: Any = None, child_goal: Any = None, **_: Any) -> None:
        # delegate_task already said "spawned N subagents"; remember the child so its own session start/end
        # lines do not flood the wall, and give it a body of its own so the wall shows who is doing what.
        try:
            if not child_session_id:
                return
            self.feed.child_sessions.append(child_session_id)
            cfg = self.feed.config()
            if not cfg.enabled:
                return
            n = self.feed.next_sub()
            name = f"{cfg.source}-sub{n}"
            parent = (self.feed.session_agent.get(parent_session_id) or {}).get("actor") or cfg.actor
            taken = {v.get("label") for v in self.feed.session_agent.values() if isinstance(v, dict)}
            parent_label = (self.feed.session_agent.get(parent_session_id) or {}).get("label")
            label = subagent_name(child_goal, child_role, self.feed.index, taken, n, parent_label)
            self.feed.session_agent[child_session_id] = {"name": name, "actor": "agent:" + name.lower(), "parent": parent, "label": label}
            if len(self.feed.session_agent) > 256:
                self.feed.session_agent.pop(next(iter(self.feed.session_agent)))
            self.feed.register_agent(name, parent, label, AGENT_TTL_S)
            self.feed.set_state("agent:" + name.lower(), "working")
            role = safe_role(child_role)
            self.feed.emit(f"delegated a task to {label}" + (f" ({role})" if role else ""), "info", "agent:" + name.lower(), parent)
        except Exception:
            pass

    def subagent_stop(self, child_session_id: Any = None, child_status: Any = None, duration_ms: Any = None, **_: Any) -> None:
        try:
            sub = self.feed.session_agent.pop(child_session_id, None) if child_session_id else None
            if sub is None:  # a child we never saw start (plugin loaded mid-run): the plain line
                if child_status == "failed":
                    self.feed.emit(PHRASES["@subagent_failed"], "warn")
                elif child_status == "completed":
                    self.feed.emit(PHRASES["@subagent_done"])
                return
            secs = int(duration_ms) // 1000 if isinstance(duration_ms, (int, float)) and duration_ms >= 0 else None
            took = f" ({secs}s)" if secs is not None else ""
            if child_status == "failed":
                self.feed.emit(f"{sub['label']} failed", "warn", sub["parent"], sub["actor"])
            elif child_status == "completed":
                self.feed.emit(f"{sub['label']} reported back{took}", "info", sub["parent"], sub["actor"])
            else:
                self.feed.emit(f"{sub['label']} stopped", "info", sub["parent"], sub["actor"])
            self.feed.register_agent(sub["name"], sub["parent"], sub["label"], AGENT_LINGER_S)  # fade out after the report
            self.feed.set_state(sub["actor"], "idle")  # the crew strip reads a finished subagent as "done"
        except Exception:
            pass


# One piece of shell text: an escape, quoted text, an opening or closing mark, a separator, a comment, `<<WORD`, a word.
SHELL_TOKEN = re.compile(
    r"""\\.|'[^']*'?|\$?\(\(|[$<>]\(|["`();&|\n]|(?<![^\s;&|()])#[^\n]*|<<<"""
    r"""|<<(?P<tabs>-?)[ \t]*(?P<word>'[^'\n]*'|"[^"\n]*"|[^\s;&|<>()]*)|[^\\'"`$<>();&|\n#]+|.""", re.S)
# The same inside double quotes and arithmetic, where only escapes, quotes and substitutions mean something.
QUOTED_TOKEN = re.compile(r"""\\.|\$\(\(|\$\(|["`()]|[^\\"`$()]+|.""", re.S)


def shell_commands(text: str) -> list[str]:
    """The simple commands in shell text, in order, substitutions included. Quoted text and substitutions read as `?`
    in the command they belong to; comments and here-document bodies are dropped."""
    parts = [""]
    stack = [["", "shell", 0]]  # what closes this level, how it reads, which part it is writing
    docs: list[tuple[str, str]] = []  # here-documents whose bodies start at the next newline
    i = 0

    def fresh() -> int:
        parts.append("")
        return len(parts) - 1

    while i < len(text):
        level = stack[-1]
        closer, mode, at = level
        m = (SHELL_TOKEN if mode == "shell" else QUOTED_TOKEN).match(text, i)
        tok, i = m.group(), m.end()
        if tok == closer:
            stack.pop()
        elif tok in ("$((", "(("):
            parts[at] += "?"
            stack += [[")", "math", at], [")", "math", at]]
        elif tok == '"':
            parts[at] += "?"
            stack.append(['"', "quote", at])
        elif tok in ("$(", "<(", ">(", "`"):
            parts[at] += "?"
            stack.append(["`" if tok == "`" else ")", "shell", fresh()])
        elif mode == "math" and tok == "(":
            stack.append([")", "math", at])
        elif mode != "shell" or tok.startswith("#"):
            continue
        elif m.group("word") is not None:
            docs.append((m.group("tabs"), m.group("word").strip("'\"\\")))
        elif tok in ("(", ")", ";", "&", "|", "\n"):
            level[2] = fresh()
            if tok == "(":
                stack.append([")", "shell", fresh()])
            while tok == "\n" and docs:
                tabs, word = docs.pop(0)
                end = re.compile(r"^%s%s(?:\n|\Z)" % (r"\t*" if tabs else "", re.escape(word)), re.M).search(text, i)
                i = end.end() if end else len(text)  # no closing word: the rest is its body
        else:
            parts[at] += " " if tok == "\\\n" else "?" if tok[0] in "'\\" else tok
    return parts


def _wrapper(name: str, flags: str, valued: str, long_flags: str, long_valued: str, operand: str = "") -> str:
    """A command that runs the rest of its line, with the options it takes. An option not listed is no match."""
    options = [rf"-[{flags}]+"]
    if valued:
        options.append(rf"-[{flags}]*[{valued}]\s*\S+")
    if long_flags:
        options.append(rf"--(?:{long_flags})(?:=\S*)?")
    if long_valued:
        options.append(rf"--(?:{long_valued})(?:=|\s+)\S+")
    return rf"{name}\s+(?:(?:{'|'.join(options)})\s+)*(?:--\s+)?{operand}"


# `hermes -p <profile>` as a whole simple command, after nothing but keywords, assignments and known wrappers.
PROFILE_CALL = re.compile(
    r"\s*(?:" + "|".join((
        r"(?:if|then|elif|else|while|until|do|!|\{|nohup)\s+",
        r"[A-Za-z_]\w*=\S*\s+",
        _wrapper("time", "apqv", "fo", "append|portability|quiet|verbose", "format|output"),
        _wrapper("nice", "0-9", "n", "", "adjustment"),
        _wrapper("exec", "cl", "a", "", ""),
        _wrapper("setsid", "cfw", "", "ctty|fork|wait", ""),
        _wrapper("env", "0iv", "Cu", "block-signal|debug|default-signal|ignore-environment|ignore-signal|null",
                 "chdir|unset"),
        _wrapper("sudo", "ABEHPSbikns", "CDRTghprtu", "askpass|background|bell|login|non-interactive|preserve-env"
                 "|preserve-groups|reset-timestamp|set-home|shell|stdin",
                 "chdir|chroot|close-from|command-timeout|group|host|prompt|role|type|user"),
        _wrapper("timeout", "fpv", "ks", "foreground|preserve-status|verbose", "kill-after|signal", r"[^\s-]\S*\s+"),
        _wrapper(r"docker\s+exec", "dit", "euw", "detach|interactive|privileged|tty",
                 "detach-keys|env|env-file|user|workdir", r"[^\s-]\S*\s+"),
    )) + r")*(?:\S*/)?hermes\s+(?:chat\s+)?(?:-p|--profile)\s+([A-Za-z0-9][A-Za-z0-9_-]{0,29})(?![^\s<>])")


def profile_called(command: str) -> Optional[str]:
    """The profile of a `hermes -p <profile>` that the shell command runs. Text that only mentions one (a quoted
    argument, a search term, a comment, a here-document) is not a call and must not reach the wall. In doubt: None."""
    for part in shell_commands(command):
        m = PROFILE_CALL.match(part)
        if m:
            return m.group(1)
    return None


ROLE_OK = re.compile(r"^[a-z][a-z0-9_-]{1,19}$")


NAME_MAX = 11  # the wall's source column is narrow; a name that fits is never cut off
# Work-type words a goal may start with when it names no known entity ("research ...", "audit ...").
WORK_WORDS = ("audit", "review", "research", "fix", "debug", "test", "build", "deploy", "scan", "plan", "write", "refactor",
              "migrate", "monitor", "check", "report", "summarise", "summarize", "search", "inspect", "investigate", "verify",
              "analyse", "analyze", "find", "update", "upgrade", "install", "configure", "tune", "clean", "probe", "create",
              "implement", "compare", "diagnose", "benchmark", "measure", "optimise", "optimize", "triage", "draft", "merge",
              "simplify", "explore", "map", "list", "run")
# An explicit name the delegating agent chose: the goal starts with "[name: prom-audit]".
NAME_TAG = re.compile(r"^\s*\[name:\s*([a-z][a-z0-9_-]{1,%d})\s*\]" % (NAME_MAX - 1), re.I)
FALLBACK_NAME = "task"  # a subagent of the main agent with nothing to name it by
GENERIC_ROLES = {"leaf", "orchestrator", "subagent", "agent", "worker", "child"}


def short_name(label: str) -> str:
    """A label shortened to at most NAME_MAX plain characters: whole when it fits, else its first word, else cut."""
    base = re.sub(r"[^a-z0-9._-]+", "", label.strip().lower())
    if len(base) <= NAME_MAX:
        return base
    first = next((t for t in re.split(r"[-_./]", base) if len(t) >= 4), "")
    return (first if first and len(first) <= NAME_MAX else base)[:NAME_MAX]


def subagent_name(goal: Any, role: Any, index: "TargetIndex", taken: set[str], n: int, parent_label: Optional[str] = None) -> str:
    """A short descriptive name for a subagent, first match wins: an explicit "[name: x]" tag at the start of the goal,
    the lab entity the goal mentions, a work-type word in the first sentence, a non-generic role, then "<parent>-w"
    (a child of a named subagent) or "task". The goal is only matched locally; only a tag that passes the name pattern
    and the secret check, a labsky label or a whitelisted word can leave. A name already worn by a live subagent gets
    a number (labsky, labsky2, ...)."""
    name = ""
    try:
        text = goal if isinstance(goal, str) else ""
        m = NAME_TAG.match(text[:80])
        if m:
            name = m.group(1).lower()
        eid = index.match([text[:2000]]) if text and len(index) and not name else None
        if not name and eid and index.labels.get(eid):
            name = short_name(index.labels[eid])
        if not name:
            first = re.split(r"[.!?\n]", text[:200].lower(), maxsplit=1)[0]
            name = next((w for w in re.findall(r"[a-z]+", first) if w in WORK_WORDS), "")
        if not name:
            r = safe_role(role)
            if r and r not in GENERIC_ROLES:
                name = short_name(r)
        if not name:
            name = (short_name(parent_label)[: NAME_MAX - 2] + "-w") if parent_label else FALLBACK_NAME
    except Exception:
        name = ""
    name = name if name and not looks_secret(name) else FALLBACK_NAME
    out, k = name, 1
    while out in taken:
        k += 1
        out = name[: NAME_MAX - len(str(k))] + str(k)
    return out


def safe_role(role: Any) -> Optional[str]:
    """A subagent's role is shown only when it is a short plain word (leaf, orchestrator); anything else is dropped."""
    try:
        r = str(role or "").strip().lower()
        return r if ROLE_OK.match(r) and not looks_secret(r) else None
    except Exception:
        return None

