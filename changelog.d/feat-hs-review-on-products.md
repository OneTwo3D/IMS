### HS Code Review moves from the sidebar to the Products page (inventory)
- The **HS Code Review** entry is gone from the sidebar, and **Inventory** is now a plain link to Products. The queue is reached from a new **HS codes to review (N)** button in the Products page header (desktop buttons and the mobile actions menu), where N is the number of pending proposals. It is shown for users who can edit products, including when N is 0.
- The review page has a **← Products** link at the top. On mobile the CSV menu is now called **More** and also holds the new button.
- Tests: button gating and label unit tests; the sidebar-children test is removed with the helper.
