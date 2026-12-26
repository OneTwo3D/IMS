# Goods-in Cambridge rollout

Sets up the goods-in warehouse and switches on the [scanner API](../mobile-api.md). Do it on a test installation first and record
the result of each check. Production waits for the owner's go-ahead.

The installation must run a release that has the scanner API, goods-in (Stock Control > Goods in) and scanner pairing
(Settings > Scanners). You need an administrator sign-in and a shell on the host.

## Commands

The commands below run as `ims` from a checkout at the running release, with the application's environment. The scripts never run as
root, and the database URL never goes on a command line.

- Test installation with an `.env` in its checkout: run them there; `ENVFILE=.env`.
- Production: run them from the [tools checkout](../../deploy/README.md#tools-checkout-on-the-production-host) after updating it.
  The environment is in `/etc/ims/ims.env`, which only root can read, so root loads it and hands it to `ims`. Do not copy it to
  another file. Leave out `--env-file` and wrap each command like this:

  ```bash
  ( set -a; . /etc/ims/ims.env; set +a; HOME=/tmp/ims-home runuser -p -u ims -- npx tsx scripts/settings-cli.ts get --key mobile_api_enabled )
  ```

## Before you start

**1. Outbound writes are held (test installation only).**

```bash
npx tsx --env-file=.env scripts/outbound-status.ts --expect-held
```

It must exit 0 and report WooCommerce, Mintsoft and Xero as held. It reads only the environment you give it, so also confirm that
no other environment file or service setting of the running application sets `WC_WRITEBACK_ALLOWED_ORIGIN`,
`MINTSOFT_WRITE_ALLOWED` or `XERO_WRITE_ALLOWED_TENANT`. Stop if any is set.

**2. The scanner API is off.** Both must print `404`:

```bash
curl -s -o /dev/null -w '%{http_code}\n' -H 'X-Api-Version: 1' <ims-url>/api/mobile/v1/meta
curl -s -o /dev/null -w '%{http_code}\n' -X POST <ims-url>/api/mobile/v1/pair
```

If not, find out who turned it on and turn it off (step 4, "Undo") before going on.

**3. Public App URL.** Settings > Company must hold an `https` address that the scanner can reach. Pairing is refused without it.

## Steps

### 1. Create the warehouse

Settings > Inventory > Warehouses > Add Warehouse: code `GIC`, name `Goods-in Cambridge`, type Standard.

| Box | State |
|-----|-------|
| Available for Sale | unticked |
| Available in Purchase Orders | ticked |
| Sync to Store (shown only with the store plugin on) | unticked |
| Default Warehouse, Default Returns | unticked |
| Active | ticked |

- Check: the list shows `GIC` as active, with no "Restricted" mark and no store sync.
- Undo: after undoing step 2 and with no stock in it, delete it. A warehouse with stock or orders is only deactivated.

### 2. Choose it as the goods-in warehouse

Settings > Inventory > Goods-in warehouse: choose `GIC`, Save.

- Check: it says "Saved.", and Stock Control > Goods in opens for `GIC` with no warning.
- Undo: choose "Not set", Save. While it is set, IMS refuses to make `GIC` sellable, synced, inactive or closed to purchase orders.

### 3. Close CBG and RES to new purchase orders

**Production: not while the Qoblex delta sync is still running.** It creates purchase orders and books receipts at `CBG` and `RES`,
and IMS refuses both once the box is unticked (see [the delta sync](../first-load-apply.md)). Do this step after the last run.

Edit `CBG` and `RES`: untick "Available in Purchase Orders", Save.

- Check: both show "Restricted" and a new purchase order does not offer them. An open order already addressed to one of them can
  still be received into it (with a warning).
- Undo: tick the box again.

### 4. Turn the scanner API on

Run it once without `--yes --confirm-admin` (a dry run that writes nothing), then with them:

```bash
npx tsx --env-file="$ENVFILE" scripts/settings-cli.ts set --key mobile_api_enabled --value true \
  --by "<your name>" --reason "goods-in rollout" --yes --confirm-admin
npx tsx --env-file="$ENVFILE" scripts/settings-cli.ts get --key mobile_api_enabled
```

`--by` is a name, not an e-mail address.

- Check: `get` shows `effective: true` and your audit entry, and the `meta` request above now prints `401`.
- Undo: the same `set` command with `--value false` (it needs `--yes --confirm-admin` too). Both requests print `404` again.

### 5. Set a PIN and pair a test scanner

Signed in as the administrator who will use the scanner, open Settings > Scanners.

1. Set scanner PIN: 6 to 12 digits, not all the same and not a straight run. Every internal user with a PIN can sign in on
   any paired scanner.
2. Pair a scanner (it may ask you to sign in again). Scan the QR code with the app, or type the code. A code works once, for
   10 minutes. Leave "Ask for a PIN" on.

- Check: the scanner is listed as Active with a "Last seen" time, and PIN sign-in on it works.
- Undo: Revoke the scanner. A PIN has no remove button: replace it (a password reset by an administrator or by e-mailed link also clears it).

### 6. Prepare returns and supplier returns

1. Settings > Inventory, return reasons: at least one active reason. The scanner cannot book a customer return without one.
2. Settings > Inventory, **Adjustment reason for scanned returns and booked arrivals**: choose one. The scanner does not offer
   returns until it is set.
3. Settings > Inventory, supplier return reasons: Damaged, Wrong item, Poor quality and Other are there to start with. Adjust the list
   if needed.

- Check: the `meta` answer of the paired scanner offers returns and lists the reasons.
- Undo: clear the adjustment reason for scanned returns.

### 7. Notifications (optional)

Settings > Scanners > Send notifications needs the sending key in the server environment (see
[Push notifications](../mobile-api.md#push-notifications)). Set a
title prefix on a test installation, so that its messages cannot be mistaken for real ones. Turning it on sends nothing that already
existed.

## Before production

- Check the warehouse link of the 3PL again (Sync > Mintsoft): the 3PL warehouse and its "Returns go to"
  warehouse are still the intended ones. A scanner parcel to the 3PL and a returned parcel both depend on it.
- Leave `refund_returns_in_transit_enabled` off until the owner decides otherwise, and `return_cases_enabled` off: return cases are
  not ready for use.
- Publish scanner app 0.5.5 or later. Older versions can count a unit twice after a lost answer.
- **No real bookings before the switchover.** While the previous stock system is still the master, a receipt, move, count or return
  booked with a scanner exists in IMS only and makes the two disagree. Use test items, and take them out again.

## Publishing the scanner app

Settings > Scanners offers the newest scanner app found on the server for download. There is no upload screen: put the APK in the
folder `scanner-app` under `UPLOAD_STORAGE_DIR` (`./uploads` of the checkout when the variable is unset). On the production host the
container path `/var/lib/onetwoinventory/uploads` is `/srv/ims/state/uploads`, so the folder is `/srv/ims/state/uploads/scanner-app`
(see [deploy/README.md](../../deploy/README.md#production-host-bluegreen-deploy)).

- The name must be exactly `ims-scanner-<major>.<minor>.<patch>-release.apk`, for example `ims-scanner-1.2.0-release.apk`, with no
  leading zeros. Anything else is ignored, including debug builds, `.part` files and symbolic links.
- The highest version number is offered (`0.10.0` is newer than `0.9.0`), whatever the file dates say. To withdraw a version,
  delete its file.
- Publishing reaches every paired scanner at once: from app version 0.6.0 the app shows an **Update** button when a newer version is
  in the folder. Deleting the file stops the offer, but a scanner that has already updated keeps the new version.
- The application's user must be able to read the file (uid 1001 in the container).
- Copy to a temporary name in the folder, then rename, so that a half-copied file is never offered.

On the production host, as root, with the APK in the current directory. The files are written as uid 1001, never as root:

```bash
v=1.2.0   # the version being published
dir=/srv/ims/state/uploads/scanner-app
as_ims='setpriv --reuid=1001 --regid=1001 --clear-groups'
$as_ims mkdir -p "$dir"
$as_ims sh -c 'umask 027; cat > "$1.part" && mv "$1.part" "$1"' sh "$dir/ims-scanner-$v-release.apk" < "ims-scanner-$v-release.apk"
```

- Check: Settings > Scanners shows that version and the size of the file, and **Download** saves it. No restart is needed.
- To install it on a device, press **Show QR code** there and scan it with the device's camera (no sign-in, valid 15 minutes;
  allow installing from the browser when Android asks). On a Zebra scanner use the camera app, not the scan trigger, which may
  not open links. The link is `/api/scanner-app/link`, which the device must be able to
  reach at the public app URL without any login in front of it. Its token appears in the address, so it may show in web server
  access logs until it expires.
- If the page shows no app although the file is there, check the name and look in the application log for `[scanner-app]`.

## End-to-end test (test installation)

A test installation may be connected to the live 3PL account. Use only a test purchase order into `GIC` and a move between `GIC`,
`CBG`, `RES` or the Cambridge quarantine warehouse. Never raise an ASN.

Make a test order for 1 unit of a real SKU into `GIC` and mark it sent. Pair a second "scanner" for `curl` (step 5) and keep its token
out of the shell history:

```bash
B=<ims-url>/api/mobile/v1
curl -s -X POST $B/pair -d '{"code":"<pairing code>","deviceName":"curl test"}'     # 201, shows the token once
read -rs TOKEN                                                                     # paste the token
api() { curl -s -H 'X-Api-Version: 1' -H @<(printf 'Authorization: Bearer %s' "$TOKEN") "$@"; echo; }
api "$B/meta"                                   # goodsInWarehouseId is GIC's id; moveTargets has RES
api "$B/lookup?code=<sku>"                      # one match; note the product id
api "$B/pos/expected"                           # the test order; note its id
api "$B/pos/<po id>"                            # note the line id
api -X POST "$B/pos/<po id>/receive" -d '{"requestId":"<uuidgen>","lines":[{"poLineId":"<line id>","qty":1}]}'
```

Before moving the unit, check:

- Stock Control > Goods in lists it.
- Analytics > Inventory Valuation, filtered to `GIC`, includes it.
- It is not available to sell: a test sales order for a SKU held only in `GIC` gets no allocation.

Then move it:

```bash
api -X POST "$B/moves" -d '{"requestId":"<another uuidgen>","productId":"<product id>","qty":1,"fromWarehouseId":"<GIC id>","toWarehouseId":"<RES id>"}'
```

- Check: the reply carries a transfer reference, and the unit has left Goods in.
- Undo: move it back with the same request, the warehouses swapped and a new `requestId`. A receipt is not undone: remove the test
  unit with a stock adjustment. Revoke the `curl test` scanner and `unset TOKEN`.
