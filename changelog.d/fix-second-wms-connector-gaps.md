### Warehouse connector groundwork
- Fixed: on a warehouse connector that cannot prove a created order's id, an order that was created in the warehouse but whose record IMS failed to save is now listed under **Sync > Exceptions** as "Warehouse order not proved to be ours", with the instruction not to create it again. No connector shipped today is affected.
