### The scanner app can update itself (scanner)

- The scanner API now says which app version this server has, and lets a paired scanner download it. From app version 0.6.0 the app offers the update itself; Android asks for confirmation.
- The first version that can do this still has to be installed with the QR code (Settings > Scanners).
- The download works while the scanner is signed out of any PIN, and also for an app that has become too old for the server.
