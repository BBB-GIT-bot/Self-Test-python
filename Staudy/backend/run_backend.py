import os
from pathlib import Path

from staudy.__main__ import main

if __name__ == "__main__":
    env_file = Path(__file__).resolve().parent.parent / ".local" / ".env"
    for line in env_file.read_text(encoding="utf-8-sig").splitlines():
        name, separator, value = line.partition("=")
        if separator and name.strip().startswith("STAUDY_"):
            os.environ[name.strip()] = value.strip()

    main()