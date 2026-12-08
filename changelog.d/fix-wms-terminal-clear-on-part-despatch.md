### Close the "cancelled in the warehouse" exception on any part despatch

- A split warehouse order that raised the exception now has it closed as soon as any part is confirmed despatched, even when the order-level status is no longer terminal. Before, it stayed open and kept suggesting a cancellation or refund for goods that had shipped. No extra warehouse reads.

Docs: none — internal bug fix; the exception simply closes when a part despatches, which the existing operator docs already describe.
