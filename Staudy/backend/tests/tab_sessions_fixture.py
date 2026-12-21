"""Serve the real app with a local clock and a synthetic model for tab tests."""

import os
import re
from datetime import datetime
from pathlib import Path
from time import monotonic, sleep

import uvicorn

from staudy import accounts
from staudy.app import create_app
from staudy.db import database_settings, now
from test_application import model_stub


def serve(model_transport=model_stub, *, followup_transport=None):
    settings = database_settings()
    if settings["host"] != "127.0.0.1" or not settings["database"].startswith("staudy_python_test"):
        raise RuntimeError("Use a dedicated staudy_python_test database on 127.0.0.1")
    clock_path = Path(os.environ["STAUDY_TEST_ACCOUNT_CLOCK_FILE"])
    gate = os.getenv("STAUDY_TEST_ACCOUNT_MODEL_GATE")

    def controlled_now():
        try:
            return datetime.fromisoformat(clock_path.read_text(encoding="utf-8").strip().removesuffix("Z"))
        except FileNotFoundError:
            return now()

    accounts.now = controlled_now

    def transport(selection, credential, system, content):
        gate_name = re.fullmatch(r"fixture-delete-wait-([0-9a-f]{8})", selection[1])
        if gate and system and gate_name:
            directory = Path(gate) / gate_name[1]
            (directory / "entered").touch()
            limit = monotonic() + 30
            try:
                while not (directory / "resume").is_file():
                    if monotonic() >= limit:
                        raise RuntimeError("The account deletion model gate was not released")
                    sleep(.02)
                return model_transport(selection, credential, system, content)
            finally:
                (directory / "released").touch()
        return model_transport(selection, credential, system, content)

    uvicorn.run(create_app(transport, followup_transport=followup_transport),
                host="127.0.0.1", port=int(os.environ["STAUDY_API_PORT"]))


if __name__ == "__main__":
    serve()
