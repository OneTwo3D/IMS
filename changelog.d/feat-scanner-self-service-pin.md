### Scanners: set your own PIN from Profile; limit on pairing guesses without a client address
- Every internal user can set their own scanner PIN on the Profile page. Who may sign in on a scanner is unchanged: only the person who paired it, and only administrators can pair.
- Pairing requests with no known client IP now have a hard limit: at most 60 well-formed codes are looked up in five minutes, then `429 rate_limited`, also for a correct code.
