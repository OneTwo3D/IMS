### A document Xero accepted is no longer shown as a failed post (accounting)
- If Xero accepted a document but IMS could not save the record of it, the failure was handled like a rejected post: the entry could end up marked as failed to post, although Xero had accepted the document. IMS now tries the save again, keeps the Xero id, and finishes the entry on a later run without sending the document a second time.
- If the save still cannot be completed after the retry limit, the entry is marked failed with a message that says Xero accepted the document under that id. Retrying it posts nothing.
- On the background queue, the waiting job for such an entry is now released so a later run can finish it.
- If Xero returned no id and the record cannot be saved, the entry is marked failed at once for you to check, instead of being sent again or left processing.
