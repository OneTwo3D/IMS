### Editing an imported order no longer puts VAT on its gift card (sales)

- A gift card line that the posted invoice carried on No VAT stays without VAT when the order is edited or a replacement is added with a return: no rate is chosen for the line, and the invoice update keeps it on No VAT with its gift card marker. Before, the edit added VAT to the card on the order and on the invoice, and the card's credit note was refused afterwards.
- With a discount over the whole order taxed per line rate, the card's share of the discount is posted and credited on No VAT too; before, the edit was refused.
- An edit or return exchange is refused, with the reason, when a line that may or may not be the card would be sent with no tax code (an order with no default VAT rate).
- This also puts a card back after an earlier update that sent it on a tax code, as long as the order line itself holds no VAT.
