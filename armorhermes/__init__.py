from __future__ import annotations

import os
from pathlib import Path
from typing import Any

from .runtime import Settings, wire


def register(ctx: Any) -> None:
    wire(ctx, Settings.from_env(os.environ, plugin_dir=Path(__file__).resolve().parent))
