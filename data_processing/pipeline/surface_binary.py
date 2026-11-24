"""Losslessly transpose a surface frame into its hot map and cold factor columns.

The JSON prefix keeps the original axes and catalogue. The body uses a native
row-major occupancy bitmap and byte-shuffled little-endian numeric columns.
Publication compresses each resource independently; this module only encodes.
"""
from __future__ import annotations

import json
import math
import re
import struct
from typing import BinaryIO

import numpy as np


_VARIABLES = {'thetao': 1, 'o2': 2, 'ph': 4}
_MICRO = 1_000_000
_INT32_MAX = (1 << 31) - 1
_MAX_HEADER_SIZE = 64 * 1024 * 1024


def _axis(values, limit):
    if not values or any(type(value) not in (int, float) or not -limit <= value <= limit for value in values):
        raise ValueError('Invalid surface coordinates')
    order = np.argsort(values)
    axis = np.asarray(values, dtype='float64')[order]
    if np.any(axis[:-1] == axis[1:]):
        raise ValueError('Duplicate surface coordinate')
    # Remap the original v2 axis indices to this ordering without resampling.
    ranks = np.empty(len(order), dtype=np.int64)
    ranks[order] = np.arange(len(order))
    return axis.tolist(), ranks.tolist()


def _optional_number(value, limit=math.inf):
    if value is None:
        return math.nan
    if type(value) not in (int, float) or not math.isfinite(value) or not 0 <= value <= limit:
        raise ValueError('Invalid surface score or fraction')
    return value


def _membership_masks(memberships, events):
    codes = {}
    for event in events:
        event_id = event['eventId']
        variables = event['variables']
        if (not isinstance(event_id, str) or not event_id or event_id in codes
                or not variables or any(variable not in _VARIABLES for variable in variables)):
            raise ValueError('Invalid surface event catalogue')
        codes[event_id] = sum(_VARIABLES[variable] for variable in set(variables))

    masks = []
    for ids in memberships:
        if not ids or any(event_id not in codes for event_id in ids):
            raise ValueError('Surface membership lacks a catalogue event')
        # Same-category events reuse the stored base score. A different
        # retained category needs the scores of the factors in that category.
        present = set(codes[event_id] for event_id in ids)
        masks_for_primary = bytearray(8)
        for primary in present:
            for other in present - {primary}:
                masks_for_primary[primary] |= other
        masks.append((present, masks_for_primary))
    return masks


def _column(values, dtype):
    data = np.ascontiguousarray(values, dtype=dtype)
    return data.view(np.uint8).reshape(-1, data.itemsize).T.tobytes()


def _score_column(scores):
    missing = np.isnan(scores)
    if np.max(scores, where=~missing, initial=0) <= _INT32_MAX / _MICRO:
        encoded = np.rint(np.where(missing, 0, scores) * _MICRO).astype('<i4')
        if (np.array_equal(encoded / _MICRO, np.where(missing, 0, scores))
                and not np.any((scores == 0) & np.signbit(scores))):
            encoded[missing] = -1
            return 4, _column(encoded, '<i4')
    # Normal map intensities are already published to six decimal places.
    # Keep doubles for data that cannot round-trip exactly through micro-units.
    return 8, _column(scores, '<f8')


def _resource(magic, header, *body):
    prefix = json.dumps(header, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode('utf-8')
    if len(prefix) > _MAX_HEADER_SIZE:
        raise ValueError('Surface header exceeds the supported size')
    return b''.join((magic, struct.pack('<I', len(prefix)), prefix, *body))


def surface_core_factors(stream: BinaryIO) -> tuple[str, ...]:
    """Read the required sidecars without decompressing the binary columns."""
    prefix = stream.read(8)
    if len(prefix) != 8 or prefix[:4] != b'OSM3':
        raise ValueError('Invalid surface binary prefix')
    size, = struct.unpack_from('<I', prefix, 4)
    if not 0 < size <= _MAX_HEADER_SIZE:
        raise ValueError('Invalid surface header size')
    raw = stream.read(size)
    if len(raw) != size:
        raise ValueError('Incomplete surface header')
    header = json.loads(raw.decode('utf-8'))
    if not isinstance(header, dict) or header.get('version') != 3:
        raise ValueError('Invalid surface header')
    factors = header.get('factors')
    if (not isinstance(factors, list) or any(not isinstance(name, str) or name not in _VARIABLES for name in factors)
            or len(factors) != len(set(factors))):
        raise ValueError('Invalid surface factor list')
    return tuple(factors)


def encode_surface_v3(payload: dict, key: str) -> tuple[bytes, dict[str, bytes]]:
    """Encode one v2 frame plus one optional sidecar per needed variable."""
    if not re.fullmatch('[0-9a-f]{24}', key):
        raise ValueError('Invalid surface content key')
    x_axis, x_ranks = _axis(payload['longitudes'], 180)
    y_axis, y_ranks = _axis(payload['latitudes'], 90)
    width = len(x_axis)
    memberships, events, rows = (payload[name] for name in ('memberships', 'events', 'rows'))
    if not 0 < len(memberships) <= 1 << 29 or not rows:
        raise ValueError('Invalid surface cell or membership count')
    masks = _membership_masks(memberships, events)
    member_bytes = 2 if len(masks) <= 1 << 13 else 4
    member_type = '<u2' if member_bytes == 2 else '<u4'

    count = len(rows)
    positions = np.empty(count, dtype=np.int64)
    members = np.empty(count, dtype=member_type)
    scores = np.empty(count, dtype=np.float64)
    fractions = np.empty(count, dtype=np.float64)
    needed = np.empty(count, dtype=np.uint8)
    factors = np.empty((3, count), dtype=np.float64)
    for i, row in enumerate(rows):
        if len(row) not in (6, 9):
            raise ValueError('Invalid surface row')
        x, y, code, member, fraction, score = row[:6]
        if (type(x) is not int or not 0 <= x < width or type(y) is not int or not 0 <= y < len(y_axis)
                or type(member) is not int or not 0 <= member < len(masks)
                or type(code) is not int or code not in masks[member][0]):
            raise ValueError('Invalid surface row coordinates or category')
        positions[i] = y_ranks[y] * width + x_ranks[x]
        members[i] = (member << 3) | code
        scores[i] = _optional_number(score)
        fractions[i] = _optional_number(fraction, 1)
        bits = masks[member][1][code]
        needed[i] = bits
        if bits:
            if len(row) != 9:
                raise ValueError('Surface row is missing factor scores')
            for j, bit in enumerate(_VARIABLES.values()):
                if bits & bit:
                    factors[j, i] = _optional_number(row[6+j])

    order = positions.argsort()
    ordered_positions = positions[order]
    if np.any(ordered_positions[:-1] == ordered_positions[1:]):
        raise ValueError('Duplicate surface cell coordinate')
    occupied = np.zeros(width * len(y_axis), dtype=np.bool_)
    occupied[ordered_positions] = True
    bitmap = np.packbits(occupied, bitorder='little').tobytes()
    score_bytes, score_column = _score_column(scores[order])
    all_affected = np.all(fractions == 1)
    ordered_needed = needed[order]
    sidecars = {}
    for j, (variable, bit) in enumerate(_VARIABLES.items()):
        selected = order[(ordered_needed & bit) != 0]
        if len(selected):
            sidecars[variable] = _resource(
                b'OSF3', {'version': 3, 'key': key, 'factor': variable, 'cellCount': count,
                          'valueCount': len(selected)}, _column(factors[j, selected], '<f8'),
            )
    header = {'version': 3, 'key': key, 'mode': payload['mode'], 'date': payload['date'],
              'depth': payload['depth'], 'longitudes': x_axis, 'latitudes': y_axis,
              'memberships': memberships, 'events': events, 'cellCount': count,
              'memberBytes': member_bytes, 'scoreBytes': score_bytes, 'fraction': 'one' if all_affected else 'f64',
              'factors': list(sidecars)}
    core = _resource(b'OSM3', header, bitmap, _column(members[order], member_type), score_column,
                     b'' if all_affected else _column(fractions[order], '<f8'))
    return core, sidecars
