### Return parcel cover: a Replaced row no longer stands for a refund's unit
- Closing a parcel as **Replaced** no longer lets a later parcel past the "already booked back by a refund" refusal: a Replaced row is not tied to a refund (it usually closes an unrelated exchange), so counting it could book one physical unit twice. Only **Refunded only** closes that refusal; the refusal text says so.
- Test: the interleaved parcel property counts supply per unit (a partly adopted row no longer drops out whole), and its committed seeds now include 533.
