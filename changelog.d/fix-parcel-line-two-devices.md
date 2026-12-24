### Two scanners packing one parcel no longer lose a unit (scanner)

- A parcel line save is now remembered by its `requestId`. A second scanner that sends the same new total from an outdated figure is told the parcel has changed (`409 changed`) instead of success, so the parcel on the screen matches what is in the box.
- A repeat of a saved request writes nothing: success while the parcel still holds that figure, and after a later save or an edit in the IMS `409 changed` with `saved: true` ("Your change was saved, but the parcel has changed since"). It can no longer be added again to a new parcel after the first one was sent.
- After a lost answer the app must repeat the same `requestId` with the same content; a new save gets `409 changed` although the first may have gone through, and scanning again would count one unit too many. The app is meant to do this from 0.5.4; with an older app, reload and count the box.
- A line save for an unknown product is `404` also when both figures are 0.
- Documentation: a tap on the pairing expiry notification opens the app's Settings (app 0.5.2 and later), not the IMS.
