"""Unit tests for the labsky-feed Hermes plugin: python3 -m unittest discover integrations/hermes"""
import importlib.util
import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN_DIR = os.path.join(os.path.dirname(_HERE), "labsky-feed")


def load_feed():
    """Import labsky-feed/feed.py as a standalone module (the plugin dir name is not a valid package name)."""
    name = "labsky_feed_under_test"
    if name in sys.modules:
        return sys.modules[name]
    spec = importlib.util.spec_from_file_location(name, os.path.join(PLUGIN_DIR, "feed.py"))
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod
