### Two scanners packing one parcel no longer lose a unit (scanner)

- A parcel line save is now remembered by its `requestId`. A second scanner that sends the same new total from an outdated figure is told the parcel has changed (`409 changed`) instead of success, so the parcel on the screen matches what is in the box.
- A repeat of a saved request writes nothing: success while the parcel still holds that figure, `409 changed` after a later save or an edit in the IMS. It can no longer be added again to a new parcel after the first one was sent.
