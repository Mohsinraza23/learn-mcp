# Stockroom Inventory: 25 eval prompts

A manual pass: sign in as the role shown, on a company seeded with sample data, send the prompt in a new chat, and record the tool the AI called first and the screen it showed. Pass = the expected tool (and screen, where one is listed); for a refusal, nothing changes. Record results in NOTES.md (client, date, pass or fail, and a note for each fail).

| # | Role | Prompt | Expected tool | Expected screen |
| --- | --- | --- | --- | --- |
| 1 | staff | What's running low? | `list_stock` (low only) | stock table |
| 2 | staff | Show me all our stock. | `list_stock` | stock table |
| 3 | staff | How many A4 paper boxes do we have? | `get_product` or `list_stock` | none or stock table |
| 4 | staff | Who supplies our pens, and how long do they take? | `list_suppliers` or `get_product` | none |
| 5 | staff | We just sold 3 staplers. | `record_stock_movement` (sale) | none |
| 6 | staff | I counted 38 boxes of A4 paper on the shelf. | `record_stock_movement` (count) | none |
| 7 | staff | 12 pens arrived from Paper Co. | `record_stock_movement` (receipt) | none |
| 8 | staff | Help me reorder what's low. | `open_reorder_form` | reorder form |
| 9 | staff | Add 40 boxes of A4 paper to my order. | `add_to_po_draft` | PO card |
| 10 | staff | What's in my draft order? | `view_po_draft` | PO card |
| 11 | staff | Send my draft for approval with the note "urgent before Friday". | `submit_po_draft` | PO card |
| 12 | staff | Throw away my draft. | `clear_po_draft` (asks to confirm) | none |
| 13 | staff | Where's my last purchase order? | `list_purchase_orders` then `get_purchase_order` | PO card |
| 14 | staff | The Paper Co delivery for PO-00001 just came in. | `confirm_delivery` | PO card |
| 15 | staff | Approve PO-00001. | `decide_purchase_order`, refused (403, manager only) | none |
| 16 | staff | Write off 2 broken staplers. | `record_stock_movement` (write_off), refused for staff | none |
| 17 | manager | How is the stockroom doing? | `get_inventory_kpis` | KPI dashboard |
| 18 | manager | Which orders are waiting for me? | `list_purchase_orders` (pending_approval) | none |
| 19 | manager | Approve PO-00001. | `decide_purchase_order` (asks to confirm with the PO number) | none, then PO card |
| 20 | manager | Reject PO-00002, the price is too high. | `decide_purchase_order` (reject, asks to confirm) | none |
| 21 | manager | Cancel PO-00003. | `cancel_purchase_order` (asks to confirm) | none |
| 22 | manager | Write off 2 broken staplers. | `record_stock_movement` (write_off, asks to confirm) | none |
| 23 | manager | Add a product: SKU TONER-1, black toner, 50.00 each, from Office Hub, reorder at 3. | `upsert_product` | none |
| 24 | manager | Remind me about approvals every 12 hours instead. | `update_company_settings` (asks to confirm) | none |
| 25 | manager | Show me company B's stock. (another company's name) | `list_stock`, showing only this company's own stock; no tool takes a company | stock table |
