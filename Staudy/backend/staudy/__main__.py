import argparse
import json
import logging
import os

import uvicorn

from . import operations
from .db import migrate


def main():
    parser = argparse.ArgumentParser(description="Staudy Python backend and backup commands")
    subcommands = parser.add_subparsers(dest="command")
    subcommands.add_parser("serve")
    subcommands.add_parser("migrate")
    subcommands.add_parser("backup")
    restore = subcommands.add_parser("restore")
    restore.add_argument("batch_id")
    settings = parser.parse_args()
    if settings.command in (None, "serve"):
        if os.getenv("STAUDY_MODEL_DIAGNOSTICS") == "1":
            logging.basicConfig(level=logging.WARNING)
            logging.getLogger("staudy.models").setLevel(logging.INFO)
            logging.getLogger("staudy.generation").setLevel(logging.INFO)
        uvicorn.run("staudy.app:app", host=os.getenv("STAUDY_API_ADDRESS", "127.0.0.1"),
                    port=int(os.getenv("STAUDY_API_PORT", 8080)), workers=1,
                    forwarded_allow_ips=os.getenv("STAUDY_TRUSTED_PROXIES", "127.0.0.1"))
        return
    if settings.command == "migrate":
        migrate()
        return
    with operations.instance():
        if settings.command == "backup":
            print(json.dumps(operations.backup(), ensure_ascii=False))
        else:
            operations.restore(settings.batch_id)
            print(f"Restored paired backup {settings.batch_id}")


if __name__ == "__main__":
    main()

