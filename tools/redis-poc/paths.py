"""Local paths for redis-poc probe scripts. Secrets are never in the repo."""
from __future__ import annotations

import os
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]


def secrets_dir() -> Path:
	env = os.environ.get("REDIS_POC_SECRETS")
	if env:
		return Path(env)
	for c in (REPO / "secrets", Path.cwd() / "secrets"):
		if c.is_dir():
			return c
	raise SystemExit(
		"Set REDIS_POC_SECRETS to a directory containing deploy.env / RUN_TOKEN / REDIS_REQUIREPASS "
		"(those files are not committed)."
	)


def out_dir() -> Path:
	env = os.environ.get("REDIS_POC_OUT")
	p = Path(env) if env else REPO / "out" / "prod"
	p.mkdir(parents=True, exist_ok=True)
	return p
