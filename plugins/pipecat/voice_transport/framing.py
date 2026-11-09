"""C-A binary framing and the ordered per-direction cursor."""

import struct

from .contracts import ContractError


HEADER = struct.Struct("<4sBBHIIIQ")
DIRECTIONS = {"capture": 1, "playback": 2}
BY_DIRECTION_BYTE = {value: name for name, value in DIRECTIONS.items()}
MAX_SEQUENCE = 0xFFFFFFFF
MAX_OFFSET = 0xFFFFFFFFFFFFFFFF


def decode_frame(contracts, raw):
    limits = contracts.audio_limits
    if not HEADER.size <= len(raw) <= limits["maxFrameBytes"]:
        raise ContractError("Invalid frame length.")
    magic, version, direction, reserved, seq, epoch, count, offset = HEADER.unpack_from(raw)
    if magic != b"PKAU" or reserved != 0 or len(raw) != HEADER.size + limits["sampleBytes"] * count:
        raise ContractError("Invalid frame structure.")
    header = contracts.validate("C-A", "VoiceAudioHeader", {
        "framingVersion": version,
        "direction": BY_DIRECTION_BYTE.get(direction),
        "sequence": seq,
        "streamEpoch": epoch,
        "sampleCount": count,
        "sampleOffset": str(offset),
    })
    return header, raw[HEADER.size:]


def encode_frame(contracts, header, pcm):
    contracts.validate("C-A", "VoiceAudioHeader", header)
    if len(pcm) != header["sampleCount"] * contracts.audio_limits["sampleBytes"]:
        raise ContractError("Invalid PCM payload size.")
    return HEADER.pack(
        b"PKAU", header["framingVersion"], DIRECTIONS[header["direction"]], 0,
        header["sequence"], header["streamEpoch"], header["sampleCount"], int(header["sampleOffset"]),
    ) + pcm


def new_cursor(direction):
    return {"direction": direction, "sequence": 0, "streamEpoch": 0, "sampleOffset": "0"}


def advance_cursor(contracts, cursor, header, final=None):
    contracts.validate("C-A", "VoiceAudioHeader", header)
    position = ("sequence", "streamEpoch", "sampleOffset")
    if cursor.get("closed") or any(cursor[k] != header[k] for k in ("direction", *position)):
        raise ContractError("Unexpected frame position.")
    count = header["sampleCount"]
    short = header["direction"] == "capture" and count < contracts.audio_limits["captureBlockSamples"]
    if short != (final is not None) or (short and final != {
        "kind": "captureFinal", **{key: header[key] for key in (*position, "sampleCount")},
    }):
        raise ContractError("Capture remainder does not match ordered control.")
    offset = int(header["sampleOffset"]) + count
    if offset - 1 > MAX_OFFSET:
        raise ContractError("Samples exceed the offset range.")
    if header["sequence"] == MAX_SEQUENCE or offset > MAX_OFFSET:
        return None
    updated = {**cursor, "sequence": header["sequence"] + 1, "sampleOffset": str(offset)}
    if short:
        updated["closed"] = True
    return updated


def advance_epoch(contracts, cursor, control):
    contracts.validate("C-A", "VoiceAudioStreamControl", control)
    if (
        control["kind"] != "advanceEpoch" or control["direction"] != cursor["direction"]
        or control["streamEpoch"] != cursor["streamEpoch"] + 1
    ):
        raise ContractError("Unexpected epoch transition.")
    return {**{k: v for k, v in cursor.items() if k != "closed"}, "streamEpoch": int(control["streamEpoch"]), "sampleOffset": "0"}
