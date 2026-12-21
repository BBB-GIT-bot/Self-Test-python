import re
import struct
from bisect import bisect_right
from pathlib import Path
from zipfile import ZipFile

import olefile
from docx import Document
from docx.table import Table
from docx.text.paragraph import Paragraph
from pypdf import PdfReader

EXTENSIONS = sorted("." + suffix for suffix in (
    "pdf doc docx txt md markdown java py js jsx ts tsx vue html css sql json xml "
    "yaml yml c h cpp hpp cs go rs kt sh ps1").split())
CHUNK_SIZE = 2000


class ParseError(Exception):
    pass


def text_blocks(path, markdown=False):
    with path.open(encoding="utf-8-sig") as source:
        section = None
        fenced = False
        block = ""
        first = 1
        number = 0
        for number, line in enumerate(source, 1):
            if "\0" in line:
                raise ParseError("FILE_PARSE_FAILED")
            stripped = line.lstrip()
            heading = re.match(r"^#{1,6}\s+(.+)", stripped) if markdown and not fenced else None
            if block and (heading or len(block) + len(line) >= CHUNK_SIZE):
                yield block, None, section, first, number - 1
                block = ""
            if heading:
                section = heading[1].strip()[:150]
            if markdown and stripped.startswith((chr(96) * 3, "~~~")):
                fenced = not fenced
            if not block:
                first = number
            block += line
        if block:
            yield block, None, section, first, number


def legacy_doc_heading_styles(table, fields):
    offset, length = struct.unpack_from("<II", fields, 8)
    sheet = table[offset:offset + length]
    if len(sheet) < 6:
        return set()
    header, count, base = struct.unpack_from("<HHH", sheet)
    result = set()
    cursor = header + 2
    for index in range(min(count, 4094)):
        if cursor + 2 > len(sheet):
            break
        length = struct.unpack_from("<H", sheet, cursor)[0]
        cursor += 2
        end = cursor + length
        name = cursor + base
        if name + 2 <= end <= len(sheet):
            size = struct.unpack_from("<H", sheet, name)[0] * 2
            if name + 2 + size <= end:
                decoded = sheet[name + 2:name + 2 + size].decode("utf-16-le", errors="replace")
                if decoded.lower().startswith("heading"):
                    result.add(index)
        cursor = end
    return result


def legacy_doc_headings(word, table, fields):
    # MS-DOC maps paragraph styles through PlcBtePapx and 512-byte PapxFkp pages.
    # https://learn.microsoft.com/en-us/openspecs/office_file_formats/ms-doc/34aaeaf3-9578-41af-a3f5-c12f6f66bf1b
    styles = legacy_doc_heading_styles(table, fields)
    offset, length = struct.unpack_from("<II", fields, 13 * 8)
    if not styles or length < 12 or (length - 4) % 8 or offset + length > len(table):
        return []
    count = (length - 4) // 8
    ranges = []
    for index in range(count):
        number = struct.unpack_from("<I", table, offset + (count + 1) * 4 + index * 4)[0] & 0x3fffff
        page = word[number * 512:(number + 1) * 512]
        if len(page) != 512 or not 1 <= page[-1] <= 29:
            continue
        for paragraph in range(page[-1]):
            bx = (page[-1] + 1) * 4 + paragraph * 13
            papx = 2 * page[bx]
            if not 0 < papx < 509:
                continue
            start = papx + (1 if page[papx] else 2)
            style = struct.unpack_from("<H", page, start)[0]
            if style in styles:
                ranges.append(struct.unpack_from("<II", page, paragraph * 4))
    return sorted(ranges)


def legacy_doc_blocks(path):
    # Word 97–2003 stores body text in the CLX piece table.
    with olefile.OleFileIO(path) as container:
        word = container.openstream("WordDocument").read()
        if len(word) < 154 or word[:2] != b"\xec\xa5":
            raise ParseError("FILE_PARSE_FAILED")
        flags = struct.unpack_from("<H", word, 10)[0]
        if flags & 0x8100:
            raise ParseError("FILE_PARSE_FAILED")
        table = container.openstream("1Table" if flags & 0x0200 else "0Table").read()
        longs = 34 + struct.unpack_from("<H", word, 32)[0] * 2
        fields = longs + 2 + struct.unpack_from("<H", word, longs)[0] * 4
        if struct.unpack_from("<H", word, fields)[0] <= 33:
            raise ParseError("FILE_PARSE_FAILED")
        raw_length = struct.unpack_from("<I", word, longs + 2 + 3 * 4)[0]
        offset, length = struct.unpack_from("<II", word, fields + 2 + 33 * 8)
        if offset + length > len(table) or raw_length > 4_000_000:
            raise ParseError("FILE_TOO_COMPLEX")
        clx = table[offset:offset + length]
        index = 0
        while index < len(clx) and clx[index] == 1:
            count = struct.unpack_from("<H", clx, index + 1)[0]
            index += 3 + count
        if index >= len(clx) or clx[index] != 2:
            raise ParseError("FILE_PARSE_FAILED")
        count = struct.unpack_from("<I", clx, index + 1)[0]
        data = clx[index + 5:index + 5 + count]
        if count != len(data) or count < 4 or (count - 4) % 12:
            raise ParseError("FILE_PARSE_FAILED")
        pieces = (count - 4) // 12
        blocks, spans = [], []
        for index in range(pieces):
            start, end = struct.unpack_from("<II", data, index * 4)
            if start >= raw_length:
                break
            size = min(raw_length, end) - start
            fc = struct.unpack_from("<I", data, (pieces + 1) * 4 + index * 8 + 2)[0]
            packed = bool(fc & 0x40000000)
            offset = (fc & 0x3fffffff) // (2 if packed else 1)
            stop = offset + size * (1 if packed else 2)
            if size < 0 or stop > len(word):
                raise ParseError("FILE_PARSE_FAILED")
            blocks.append(word[offset:stop].decode("cp1252" if packed else "utf-16-le", errors="replace"))
            spans.append((start, offset, 1 if packed else 2))
        starts = [entry[0] for entry in spans]
        headings = legacy_doc_headings(word, table, word[fields + 2:])
        heading_starts = [entry[0] for entry in headings]
        cursor, section = 0, None
        for paragraph in "".join(blocks).split("\r"):
            length = len(paragraph.encode("utf-16-le", errors="surrogatepass")) // 2
            line = paragraph.replace("\x07", " ").strip()
            mark = min(cursor + length, raw_length - 1)
            span = bisect_right(starts, mark) - 1
            if line and span >= 0:
                first, offset, width = spans[span]
                location = offset + (mark - first) * width
                index = bisect_right(heading_starts, location) - 1
                if index >= 0 and location < headings[index][1]:
                    section = line[:150]
            if line:
                yield line, None, section, None, None
            cursor += length + 1


def document_blocks(path, extension):
    if extension == ".pdf":
        with path.open("rb") as source:
            document = PdfReader(source)
            if len(document.pages) > 3000:
                raise ParseError("FILE_TOO_COMPLEX")
            for number, page in enumerate(document.pages, 1):
                yield page.extract_text() or "", number, None, None, None
    elif extension == ".docx":
        with ZipFile(path) as zip_file:
            entries = zip_file.infolist()
            if (len(entries) > 1500 or sum(e.file_size for e in entries) > 64 * 1024 * 1024
                    or any(e.file_size > 16 * 1024 * 1024 for e in entries)):
                raise ParseError("FILE_TOO_COMPLEX")
        section = None
        for element in Document(path).iter_inner_content():
            if isinstance(element, Paragraph):
                if element.style and element.style.name.lower().startswith("heading"):
                    section = element.text.strip()[:150]
                yield element.text, None, section, None, None
            elif isinstance(element, Table):
                for row in element.rows:
                    for cell in row.cells:
                        yield cell.text, None, section, None, None
    elif extension == ".doc":
        yield from legacy_doc_blocks(path)
    else:
        yield from text_blocks(path, extension in (".md", ".markdown"))


def parse(path, filename):
    chunks = []
    characters = 0
    try:
        for block, *metadata in document_blocks(path, Path(filename).suffix.lower()):
            characters += len(block)
            if characters > 4_000_000:
                raise ParseError("FILE_TOO_COMPLEX")
            for offset in range(0, len(block), CHUNK_SIZE):
                content = block[offset:offset + CHUNK_SIZE].strip()
                if content:
                    chunks.append((content, *metadata))
                    if len(chunks) > 8000:
                        raise ParseError("FILE_TOO_COMPLEX")
    except ParseError:
        raise
    except Exception:
        raise ParseError("FILE_PARSE_FAILED") from None
    if not chunks:
        raise ParseError("NO_EXTRACTABLE_TEXT")
    return chunks

