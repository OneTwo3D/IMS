### RFQ email now attaches the PDF (purchasing)

- **Email RFQ** no longer opens a `mailto:` link that said "Please find attached" and attached nothing. It queues the request for quotation on the email outbox with the RFQ PDF attached, exactly like the purchase order email: same permission, same SMTP settings and suppression list, same "Email purchase orders to suppliers" switch (off by default; when it is off the button says so and nothing is sent). The queued email is recorded in the order's activity.
- The RFQ PDF is now rendered by one shared function for the download and the email.
