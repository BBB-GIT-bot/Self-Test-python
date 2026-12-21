"""Control the parser and model only for the local upload draft browser test."""

import json
import os
import re
from pathlib import Path
from time import monotonic, sleep

from staudy import documents
from staudy.models import ModelError
from tab_sessions_fixture import serve
from test_application import model_stub


def main():
    root = Path(os.environ["STAUDY_TEST_DRAFT_GATES"])
    parse_document = documents.parse

    def parse(path, name):
        controlled = re.fullmatch(r"draft-(late|retry)-([0-9a-f]{8})\.txt", name)
        if controlled:
            variant, run = controlled.groups()
            gate = root / run
            if variant == "retry" and not (gate / "parse-retry").is_file():
                raise documents.ParseError("FILE_PARSE_FAILED")
            if variant == "late":
                (gate / "parse-entered").touch()
                limit = monotonic() + 45
                while not (gate / "parse-resume").is_file():
                    if monotonic() >= limit:
                        raise documents.ParseError("FILE_PARSE_FAILED")
                    sleep(.025)
        return parse_document(path, name)

    def transport(selection, credential, system, content):
        controlled = re.fullmatch(r"fixture-draft-fail-([0-9a-f]{8})", selection[1])
        if controlled and system and "neededSingle" in json.loads(content):
            gate = root / controlled[1]
            if not (gate / "model-retry").is_file():
                raise ModelError("MODEL_TIMEOUT")
        return model_stub(selection, credential, system, content)

    documents.parse = parse
    serve(transport)


if __name__ == "__main__":
    main()
