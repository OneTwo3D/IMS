### Changing a product's stock on the handheld scanner (stock control)
- The scanner app can now set one product's stock in a warehouse that IMS manages itself to a new total, with an adjustment reason that fits the direction. It is booked at once as an ordinary stock adjustment.
- It is refused, with the current figure, when stock has changed since the scanner showed it. A PIN sign-in is needed while the scanner asks for one.
- No migration and no new setting. `GET /api/mobile/v1/meta` gains `stockWarehouses` and `adjustReasons`; new endpoint `POST /api/mobile/v1/adjustments`.
