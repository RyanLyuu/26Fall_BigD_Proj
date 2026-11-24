"""Check the binary wire format independently of the publisher implementation."""
import json
import math
import struct
import unittest
from io import BytesIO

from data_processing.pipeline.surface_binary import encode_surface_v3, surface_core_factors


KEY = '0123456789abcdef01234567'


def unpack(resource, magic):
    tag, size = struct.unpack_from('<4sI', resource)
    if tag != magic:
        raise AssertionError(f'wrong magic: {tag!r}')
    return json.loads(resource[8:8+size]), resource[8+size:]


def unshuffle(data, type_code):
    fmt = struct.Struct('<'+type_code)
    count = len(data)//fmt.size
    if count*fmt.size != len(data):
        raise AssertionError('Partial shuffled column')
    return [fmt.unpack(bytes(data[j*count+i] for j in range(fmt.size)))[0] for i in range(count)]


def nullable(values):
    return [None if math.isnan(value) else value for value in values]


def payload(rows, memberships, events, longitudes=(179.875, -179.875, 0.125),
            latitudes=(1.125, 0.875, 0.625)):
    return {'version': 2, 'mode': 'historical', 'date': '2026-09-01', 'depth': 1,
            'longitudes': list(longitudes), 'latitudes': list(latitudes),
            'memberships': memberships, 'events': events, 'rows': rows}


class SurfaceBinaryTests(unittest.TestCase):
    def test_core_and_factors_are_aligned_by_original_native_cell(self):
        events = [
            {'eventId': 'triple', 'variables': ['thetao', 'o2', 'ph'], 'label': '三要素复合事件'},
            {'eventId': 'pair', 'variables': ['o2', 'ph']},
            {'eventId': 'heat', 'variables': ['thetao']},
            {'eventId': 'alt-trip', 'variables': ['thetao', 'o2', 'ph']},
        ]
        memberships = [['triple', 'pair', 'heat'], ['heat'], ['triple', 'alt-trip']]
        rows = [
            [0, 0, 7, 0, None, 0, 3.6, 0.9, None],
            [2, 2, 1, 1, 1, 2.147489],
            [1, 1, 7, 2, 0, None, 2.3, 0.7, 3.0],
            [2, 0, 7, 0, 0.375, 0.123456, None, 1/3, 15.02345678912345],
        ]
        core, factors = encode_surface_v3(payload(rows, memberships, events), KEY)
        header, body = unpack(core, b'OSM3')
        self.assertEqual(header, {
            'version': 3, 'key': KEY, 'mode': 'historical', 'date': '2026-09-01', 'depth': 1,
            'longitudes': [-179.875, 0.125, 179.875], 'latitudes': [.625, .875, 1.125],
            'memberships': memberships, 'events': events,
            'cellCount': 4, 'memberBytes': 2, 'scoreBytes': 4, 'fraction': 'f64',
            'factors': ['thetao', 'o2', 'ph'],
        })
        # Row-major occupancy spans two bytes: (x, y) = (1,0), (0,1), (1,2), (2,2).
        self.assertEqual(body[:2], bytes([0b10001010, 0b00000001]))
        self.assertEqual(unshuffle(body[2:10], 'H'), [9, 23, 7, 7])
        self.assertEqual(unshuffle(body[10:26], 'i'), [2147489, -1, 123456, 0])
        self.assertEqual(nullable(unshuffle(body[26:], 'd')), [1, 0, .375, None])
        self.assertEqual(set(factors), {'thetao', 'o2', 'ph'})
        for name, expected in [('thetao', [None, 3.6]), ('o2', [1/3, .9]), ('ph', [15.02345678912345, None])]:
            factor_header, body = unpack(factors[name], b'OSF3')
            self.assertEqual(factor_header, {'version': 3, 'key': KEY, 'factor': name,
                                              'cellCount': 4, 'valueCount': 2})
            self.assertEqual(nullable(unshuffle(body, 'd')), expected)

    def test_score_double_fallback_and_constant_fraction_do_not_lose_information(self):
        events = [{'eventId': 'heat', 'variables': ['thetao']}]
        scores = [2147.483648, 1/3, None, -0.]
        rows = [[i, 0, 1, 0, 1, score] for i, score in enumerate(scores)]
        core, factors = encode_surface_v3(payload(rows, [['heat']], events,
                                              longitudes=(1.125, 1.375, 1.625, 1.875)), KEY)
        header, body = unpack(core, b'OSM3')
        self.assertEqual(header['fraction'], 'one')
        self.assertEqual(header['scoreBytes'], 8)
        self.assertEqual(len(body), 2 + 4*2 + 4*8)
        self.assertEqual(body[:2], b'\x00\x0f')
        actual = nullable(unshuffle(body[10:], 'd'))
        self.assertEqual(actual, scores)
        self.assertEqual(math.copysign(1, actual[-1]), -1)
        self.assertEqual(factors, {})

    def test_member_index_beyond_packed_uint16_uses_uint32(self):
        members = [[f'e{i}'] for i in range(8193)]
        events = [{'eventId': ids[0], 'variables': ['o2']} for ids in members]
        core, factors = encode_surface_v3(payload([[0, 0, 2, 8192, 1, 1]], members, events), KEY)
        header, body = unpack(core, b'OSM3')
        self.assertEqual(header['memberBytes'], 4)
        self.assertEqual(unshuffle(body[2:6], 'I'), [(8192 << 3) | 2])
        self.assertEqual(factors, {})

    def test_only_needed_factor_is_emitted(self):
        events = [{'eventId': 'heat', 'variables': ['thetao']},
                  {'eventId': 'double', 'variables': ['thetao', 'ph']}]
        core, factors = encode_surface_v3(
            payload([[0, 0, 5, 0, 1, 2, 1, 2, 3]], [['double', 'heat']], events), KEY,
        )
        self.assertEqual(set(factors), {'thetao'})
        self.assertEqual(unshuffle(unpack(factors['thetao'], b'OSF3')[1], 'd'), [1])
        stream = BytesIO(core)
        self.assertEqual(surface_core_factors(stream), ('thetao',))
        self.assertEqual(stream.tell(), 8 + struct.unpack_from('<I', core, 4)[0])

    def test_rejects_invalid_factor_headers(self):
        for factors in [['ph', 'ph'], ['incorrect'], 'o2', None]:
            header = json.dumps({'version': 3, 'factors': factors}).encode('utf-8')
            with self.subTest(factors=factors), self.assertRaises(ValueError):
                surface_core_factors(BytesIO(struct.pack('<4sI', b'OSM3', len(header)) + header))
        with self.assertRaises(ValueError):
            surface_core_factors(BytesIO(struct.pack('<4sI', b'OSM3', 64) + b'{}'))

    def test_rejects_ambiguous_grid_or_membership_and_missing_factor_values(self):
        events = [{'eventId': 'heat', 'variables': ['thetao']},
                  {'eventId': 'double', 'variables': ['thetao', 'o2']}]
        row = [0, 0, 1, 0, 1, 1]
        for label, bad in [
            ('missing event', payload([row], [['ghost']], events)),
            ('duplicate position', payload([row, row], [['heat']], events)),
            ('duplicate axis', payload([row], [['heat']], events, longitudes=(.125, .125))),
            ('missing factors', payload([[0, 0, 3, 0, 1, 1]], [['double', 'heat']], events)),
        ]:
            with self.subTest(label=label), self.assertRaises(ValueError):
                encode_surface_v3(bad, KEY)


if __name__ == '__main__':
    unittest.main()
