# User Management & Security

## Your Profile

Visit **Profile** from the user menu in the top-right corner (or navigate to `/profile`) to manage your account. The page has **Profile Details** (photo, name, email, role) and **Security** (password, two-factor authentication and passkeys).

### Avatar

Use **Upload Photo** (or **Change Photo**; **Remove** takes it away) to personalise your account. Supported formats:

- JPEG, PNG, WebP, GIF
- Maximum file size: 2 MB

Your avatar updates instantly in the top bar after uploading.

### Name & Email

Edit your display name and email address directly on the profile page. Changes take effect immediately, with two rules for the email address, which is also your sign-in:

- Changing it needs a **recent sign-in**. If you have been signed in for a while you are told "Please sign in again to change your email address"; sign in again and retry.
- A **Supplier** login cannot change its own email. Ask the buyer who issued the login to change it for you.

Changing your email address too many times in a short period is refused for a while.

### Role

Your role is displayed on the profile page but cannot be changed by you — only an administrator can assign roles. See [Roles and what each can do](#roles-and-what-each-can-do) below.

### Join Date

The date your account was created is shown under your name on your profile (**Joined ...**) for reference.


### Scanner PIN

Every internal user (not a Supplier) can set their own scanner PIN under **Set scanner PIN** on the profile page: 6 to 12 digits, not all the same digit, not a straight run and not a date such as a birthday. After 20 wrong PINs since your last PIN sign-in or PIN set, the PIN is locked: the scanner and your profile page say so, and you set a new one here to sign in again. Setting it needs a recent sign-in, signs you out of any scanner, and is recorded in the Activity log. A password reset by an administrator or by the e-mailed link clears the PIN, so set it again afterwards; changing your own password keeps it. With it you can sign in on any scanner an administrator has paired; you then act with your own role, and what you do is recorded in your name. See [Settings](settings.md#scanners-settings--scanners).


## Changing Your Password

Click **Change Password** on your profile page to open the password dialog. You will need to provide:

- Your current password
- A new password that meets the password policy:
  - **Minimum 12 characters**
  - At least one **uppercase letter**
  - At least one **lowercase letter**
  - At least one **number**
  - At least one **symbol** (anything non-alphanumeric)
  - Not in the system's deny-list of common weak passwords (e.g. `password123`, `Welcome2024!`)
- Confirmation of the new password

If your new password fails any rule, or the two entries differ, a message under the field says so before anything is sent. The policy is enforced consistently wherever a password is created or changed. Changing your password signs your sign-ins out, so expect to sign in again on your devices. It also **removes all your passkeys** and cancels any unused password reset link, in case either was created by someone else. Sign in with the new password (and your authenticator code) and add a passkey again from your profile.


## Forgotten Password

On the login page, click **Forgot password?** (next to the password box), enter your email address and click **Send reset link**.

- The page always says "If an account exists for that email, a password reset link is on its way", whether or not the address is registered, so it cannot be used to find out who has an account. Only an active account is sent a link.
- The email carries a **Reset password** button. The link **expires in 60 minutes and works once**. Requests are rate limited, so repeated requests in a short time stop sending emails for a while.
- The link opens a page where you type the **New password** twice (**Confirm new password**) under the same password policy. On success you are told "Your password has been updated" and can go to sign in. All your existing sign-ins on other devices are ended.
- "This reset link is invalid or has expired. Request a new one." means the link was already used, is older than 60 minutes, or was copied incompletely. Use **Request a new link**.
- No email arriving usually means outbound email is not working (see Settings > Company > Email and use **Test SMTP**), or the address is not the one on your account. An administrator can also set a new password for you from **Settings > Users**.
- Resetting a password does not turn off two-factor authentication; you still need your authenticator code to sign in.
- Resetting a password **removes all your passkeys**, in case one was added by someone else. Sign in with the new password (and your authenticator code) and add a passkey again from your profile.
- Resetting a password also **clears your scanner PIN** and signs you out of any scanner. The page says so if you had one; set a new one under **Set scanner PIN** on your profile. A scanner you paired yourself stops working when your password changes and has to be paired again, by an administrator.


## Confirming It's You (Re-authentication)

Sensitive actions ask you to prove it is you again, even though you are already signed in. A **Confirm it's you** box appears and asks for your **Password** (and your **Authenticator code** if you use two-factor authentication); click **Confirm** to carry on with the action, or **Cancel** to stop. You see it when you, for example:

- create, change or delete a user (Settings > Users)
- create, restore or delete a backup
- download an export that holds customer personal data (see [Exporting customer data](#exporting-customer-data))
- save the mail server (Email / SMTP), the Public App URL, the TrackShip API key or the activity-log retention
- save or test connector credentials, or run an integration action that cannot be undone (replaying work from the sync exceptions inbox, settling a ledger row, retrying failed accounting rows)
- reset the database
- change your own sign-in email
- turn on two-factor authentication (**Enable 2FA**) or add a passkey (**Add Passkey**) on your profile

Once you have confirmed, you are not asked again for a short time (15 minutes by default). If the password is wrong, the box says "Re-authentication failed." and the action is not carried out.


## Confirmation Dialogs

Risky or irreversible actions open a confirmation dialog instead of acting at once. It names what will happen and has a **Cancel** button next to the action button, which is coloured red for destructive actions. Depending on the action the dialog also asks for one or both of:

- **Type the name to confirm** — for example the backup file name before **Delete backup**, or the word the screen shows before a restore. The action button stays disabled until you type it exactly.
- **A tick box** — for example "I have checked Xero and none of these documents already exist there" before **Retry all failed rows**. The button stays disabled until it is ticked.

While the action is running the dialog cannot be dismissed. If the action fails, the reason is shown in the dialog. A failure does not always mean nothing happened: actions that write to another system item by item (for example generating missing tax rates in Xero) keep the items that were created before the failure. Read the per-item result the action shows, and check the other system (for example Xero) before you retry.


## Two-Factor Authentication (TOTP)

Add an extra layer of security by enabling time-based one-time passwords (TOTP).

### Setting Up

1. On your profile page, under **Security**, click **Enable 2FA**
2. Scan the QR code with your authenticator app (Google Authenticator, Authy, 1Password, or any TOTP-compatible app)
3. Enter the six-digit code from your app to confirm setup

Turning two-factor authentication on signs out your existing sessions, so sign in again with a code.

### Replacing your authenticator

To move to a new phone or app, click **Replace authenticator** on your profile. You may be asked to **Confirm it's you** first. Scan the new QR code, then enter a code from your **current** authenticator and a code from the **new** one. The current authenticator keeps working until both are accepted; then only the new one works and you sign in again.

The current code cannot be one you have just used, for example in the **Confirm it's you** box: wait for the app to show the next one. A recent sign-in on its own is not enough, so someone at your open session cannot swap in their own authenticator.

### Signing In with TOTP

When two-factor authentication is enabled, you will be prompted for a code from your authenticator app after entering your email and password.

Each code works **once**. If you sign in and then, within the same 30 seconds, are asked for a code again (for example in the **Confirm it's you** box), you will see "That code was already used": wait for the app to show the next code.

### Turning it off, or losing your authenticator

You can turn it off yourself: click **Disable 2FA** on your profile and enter a current code from the app. There is no button for an administrator to turn it off for someone else on **Settings > Users** (the **2FA** column there only shows whether it is on). If you lost your device and cannot produce a code, you can neither turn it off nor replace it: ask your system administrator to reset your two-factor setting.


## Passkeys (WebAuthn)

Passkeys let you sign in using biometrics, security keys, or other platform authenticators — no password required.

### Registering a Passkey

1. On your profile page, scroll to the **Passkeys** section
2. Click **Add Passkey**
3. Follow your browser or device prompts to create the passkey (fingerprint, face recognition, hardware key, etc.)

### Signing In with a Passkey

On the login page, click **Sign in with Passkey** instead of entering your email and password. Your browser will prompt you to use your registered passkey.

Passkey authentication is considered strong authentication, so TOTP is not required when signing in with a passkey.

### Managing Passkeys

From your profile page you can:

- **Rename** a passkey (the pencil icon) to help identify it (e.g. "MacBook Touch ID", "YubiKey")
- **Delete** a passkey you no longer use (the bin icon)


## Login Page

The login page provides two ways to sign in:

- **Email and password** — the standard login form, followed by a TOTP prompt if two-factor authentication is enabled. **Forgot password?** is next to the password box (see [Forgotten Password](#forgotten-password)).
- **Sign in with Passkey** — a single button that triggers your browser's passkey flow

After several failed sign-ins for the same email the page asks you to wait a few seconds before the next try (the wait grows with each further failure, up to 15 minutes). Wait for it and sign in with the correct password as normal; nobody is locked out. A browser you have signed in from before remembers you (a secure cookie, kept up to 180 days), so it is not made to wait just because someone else is guessing your email; clear your cookies and the wait applies again. If your session ended (you were signed out by an administrator's change, or it expired) the login page says so above the form. Some installations also show a bot check on the form.


## User Administration (Settings > Users)

Administrators can manage all user accounts from **Settings > Users**:

The list shows each user's name, email, role, linked supplier, status (Active or Inactive), whether **2FA** is on and the last login.

- **Add User** — add a new user with name, email, password (under the password policy) and role. A **Supplier** user must be linked to a supplier company. A missing or wrong entry is marked under its field, and you are asked to confirm it is you only once the form is right. **Edit** checks the same way.
- **Edit** (pencil icon) — change the name, email, a **New Password** (leave blank to keep the current one; setting one also removes that user's passkeys and unused reset links, and for someone other than yourself clears their scanner PIN and signs them out of any scanner; you are told if they had a PIN, and they set a new one on their profile), the role, the **Linked Supplier**, or untick **Active** to deactivate the account (the person can no longer sign in, but their history stays).
- **Delete** (bin icon) — remove the account. The dialog asks what to do with the sales orders the user owns: **keep the name as plain text** on them, or **reassign them to another active user**. This cannot be undone.

Safeguards: you cannot change your own role away from Administrator, deactivate yourself or delete yourself, and at least one active Administrator must always remain. Changing a user's role, email, active status, linked supplier or password signs that user out everywhere, so they sign in again with the new access. The role list under the table (**Role Permissions**) summarises what each role is for. Creating, changing and deleting users asks you to confirm it is you (see above), and each change is recorded in the Activity log under the `auth` tag. Role assignment is validated on both client and server to prevent privilege escalation.

**Scanners.** A handheld scanner is paired under the name of the administrator who pairs it, acts as a Warehouse user, and can be revoked at any time on **Settings > Scanners**. Any internal user can set their own scanner PIN on their [Profile](#your-profile) page without access to the Scanners page, and can then sign in with it on any paired scanner, chosen by name, acting with their own role (also where that allows less than Warehouse). An administrator can switch off **Ask for a PIN** for one scanner; anyone holding it can then book, scrap and change stock in the pairing person's name. If the person who paired a scanner is deactivated, their scanners stop working immediately. See [Settings](settings.md#scanners-settings--scanners).


## Roles and what each can do

| Role | Sidebar sections it sees | Notable limits |
|---|---|---|
| **Administrator** | Everything, including Integrations, Activity and all Settings pages | None |
| **Manager** | Dashboard, Inventory (including the HS codes to review button), Stock Control, Purchases (including approving large purchase orders), Sales, Analytics, Manufacturing, Integrations, Activity | No Settings and no user management. Cannot set up or change the WooCommerce connection (store URL, API keys, webhook secret, erasure login) |
| **Warehouse** | Dashboard, Inventory (can edit products and use the HS codes to review button; no cost prices), Stock Control (adjustments and transfers), Purchases (receive goods; cannot create orders or record supplier invoices), Sales (process and ship; cannot create orders or refund), Manufacturing, inventory-ledger reports | No Integrations, no Activity, no Settings, no other Analytics |
| **Finance** | Dashboard, Inventory (read, with prices), Purchases (create, supplier invoices; cannot approve purchase orders), Sales (read, refunds), Analytics | No Stock Control, no Manufacturing, no Integrations, no Activity, no Settings; cannot create or process sales orders |
| **Read Only** | Dashboard, Inventory, Purchases, Sales, Analytics (all view-only) | Cannot change anything; supplier prices, purchase order amounts and purchase and cost reports are not shown to this role |
| **Supplier** | Their own portal only (see below) | No access to the internal system |

The **Role Permissions** panel on Settings > Users shows a one-line summary of each role. Refunds, and seeing cost prices, are limited to the Administrator, Manager and Finance roles; Warehouse and Read Only users do not see cost prices.

**Stock value.** Seeing stock value and unit cost is the `inventory.prices` permission, held by Administrator, Manager and Finance only. It covers every stock report (Stock on Hand, Inventory Aging, Dead Stock, Slow Stock, the Stock Movement Ledger, Stock Adjustments, Stock Transfers and Stock Counts, including their CSV exports and the minimum-value filters), the **COGS Value** column on the product list, and the COGS value, average unit cost and FIFO cost layers on a product page. For other roles the figures are not sent to the browser at all, so they cannot be read from the page source or a download; those roles still see quantities. This also covers stock counts (the **Est. value** column and value sort) and the stock-levels and adjustments CSV exports (cost columns left blank). **Supplier prices and manufacturing costs.** The same `inventory.prices` permission also hides purchase and manufacturing costs from Warehouse and Read Only. Nothing below is sent to their browser, so it cannot be read from the page source, a download or a PDF; they still see quantities, SKUs, statuses and dates, and Warehouse can still receive goods.
- **Product page**: the Suppliers card still lists each supplier and its SKU, but not the last price, the base-currency equivalent or the FX rate.
- **Purchase orders**: the list shows a dash for totals; the order page has no unit cost, discount, line total, subtotal, tax, additional cost or total, no landed-cost or freight amounts, and no Bills or supplier credit note cards. The Linked Landed Cost POs panel still lists the linked orders by reference and supplier, without amounts. The Attachments card lists only receiving paperwork (packing lists, delivery notes, certificates of conformity): priced documents (supplier quotes, pro-formas and anything filed as Other) are not listed and their download and delete are refused. A Warehouse user can upload receiving paperwork, never a priced type; Read-only users cannot upload. The PO PDF opened by these roles is an unpriced copy (quantities and delivery dates, no unit cost, line total or totals block). The purchase-orders CSV export keeps its price and discount columns but leaves them blank. The Open POs value and the incoming-PO totals on the dashboard are withheld too. The **Products** CSV export does not read cost layers for these roles: its Inventory Value column is blank.
- **Sales orders**: the COGS and Margin columns, cards and per-line COGS/margin are not shown on the sales order list or page (line COGS divided by quantity is the landed supplier cost). Revenue and totals are unchanged.
- **Receiving**: the purchase order page opens for Warehouse without the Warehouse ASN controls (the ASN state is Sync-permission only), and a receipt that held a landed credit at zero reports it without amounts; the full text stays in the Activity log. The Xero prepayment card shows the locked rate but not the prepayment total. Edit and Create Bill buttons appear only to roles that can create or bill purchase orders.
- **Manufacturing**: the order page has no Manufacturing costs card, the manufacturing order PDF omits the cost-lines section, and the cost lines cannot be read through the app at all.

Reports that carry supplier or purchase costs (Open POs, Supplier Performance, Purchase Price Variance, Spend, Production Variance, WIP) were already limited to Administrator, Manager and Finance.

## Exporting customer data

Downloading customer personal data in bulk is limited to **Administrator** and **Manager**, except that **Finance** may also download the four files marked below. It covers:

- the **Customers** CSV export and the **Sales orders** CSV export
- **Sales Statistics** CSV: the Shipments, Details, Invoices and Aging tabs (Finance: Invoices and Aging only)
- **Sales reports** CSV: Customer Mix, Returns, and Sales Analytics grouped by customer
- **COGS Report** CSV grouped by customer
- **Finance** CSV: AR Aging and FX Gain/Loss (Finance: both). These reports open for Administrator and Finance only, as before

Each role sees only the export buttons it may use; they still see the records and reports on screen as before. The download asks you to [confirm it is you](#confirming-its-you-re-authentication) if your sign-in is not recent, and is recorded in the Activity Log with your name, which export it was and the number of rows. CSV **templates** for import are not affected.

## Notifications

Internal users see their own notifications and the ones addressed to everyone. A **Supplier** login sees only notifications addressed to it.

## Permission System

The system includes a role-based access control (RBAC) layer. Permissions control:

- **Sidebar filtering** — each role sees only the navigation items relevant to their access level
- **Server action authorisation** — every server action verifies the caller's permission before executing. A server action is a directly callable HTTP endpoint, so this is the boundary; hiding a menu item or gating a page is not
- **Internal vs external principals** — every role except **Supplier** holds the `internal` permission. Supplier is an *external* party, so the reads that any signed-in staff member may perform (products, customers, sales and purchase orders, stock, warehouses, the user list) require `internal` and refuse a supplier session outright
- **API route protection** — cron endpoints require the `CRON_SECRET` bearer header in production


## Supplier Portal

Users with the **Supplier** role access a dedicated portal with its own navigation:

- **RFQs** — view requests for quotation that the buyer has sent (never drafts) and submit quotes (with prices, quantities, PO number, delivery date, and shipping details). After you submit, the RFQ opens read-only with a "Quote submitted" confirmation.
- **Purchase Orders** — view purchase orders addressed to their supplier company (drafts and orders cancelled before they were sent are hidden)
- **My Products** — view products linked to their supplier (without financial data such as prices, margins, or COGS)

Supplier users are linked to a supplier company record. Signing in takes them straight to the portal (RFQs). They cannot access prices, margins, COGS data, or analytics.

Two separate controls keep a supplier inside its own data, and they are not substitutes for one another:

- **Outside the portal**, a supplier is refused entirely. The internal purchasing, sales, inventory and settings endpoints require a permission no supplier holds, so a supplier session cannot read another company's orders even by calling the endpoint directly.
- **Inside the portal**, a permission proves nothing — every supplier holds the same supplier-portal permissions. Each query is therefore filtered by the signed-in user's own supplier id, and any record fetched by id is re-checked for ownership before it is returned. Asking for another supplier's RFQ by id returns nothing, and neither does asking for a purchase order that has not been sent yet.


## Sessions

- Sessions are JWT-based and last for 30 days
- An administrator changing your role, email, active status or password, you changing your password, or a password reset, ends your existing sign-ins everywhere and you are asked to sign in again
- The top bar displays your avatar and name throughout your session
- Signing out clears your session immediately

## Sign-in Records

The [Activity Log](activity-log.md) records sign-ins under the `auth` tag, with the method (password, password with authenticator code, or passkey) and the address the request came from. It also records refused attempts: a wrong password or passkey, a wrong or reused authenticator code, a failed re-authentication, and attempts refused because there were too many. Passwords and codes are never recorded, and an email address that matches no account is stored only as a scrambled reference, so repeated attempts can be matched without showing the address. The **last login** column in **Settings > Users** shows the last completed sign-in.

Refused attempts are limited so that they cannot fill the log: after a few of the same kind within 15 minutes, further ones are only counted, and the count is written with the next recorded attempt. The address shows as `unknown` if the server is not set up to read it from its proxy.
