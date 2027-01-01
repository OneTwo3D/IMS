### New Order form defaults (sales)

- **VAT.** A new order no longer starts on "No VAT" with prices marked as including VAT. The VAT Rate box starts on Automatic, shows the rate the products give for the destination country and saves it with the order. The form says which country it used, says when a general rate is used or when no rate can be taken from the products, and refuses a line with no VAT rate at all. A rate chosen by hand goes back to automatic, with a notice, when the customer or destination changes. Edited and cloned orders keep their rate.
- **Customer.** The customer list is now a search box (name, company, email or postcode) showing email, address and order count, so duplicates can be told apart.
- **New customer** opens the full customer form on top of the order, and can take an existing record from the duplicate warning.
- **Sales representative** lists active internal users only, and saving refuses anyone else. An order keeps the representative it already has. A CSV import may name past representatives but not a supplier-portal user.
