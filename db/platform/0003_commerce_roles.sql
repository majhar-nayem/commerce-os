-- Commerce and support roles (Part 05 §5.4). The catalogue so far held only the reconciliation roles,
-- so a merchandiser or a support agent could not be granted at all.
-- Ranks feed INV-T-6 (nobody grants a role ranked above their own). They sit between the existing ranks:
-- a support agent can grant nothing above reading, and a support lead ranks below an approver because
-- configuring routing, SLAs, macros and articles moves no money.
INSERT INTO roles (name, description, rank) VALUES
  ('support_agent',       'Work support tickets for the merchants in scope',                        15),
  ('merchandiser',        'Manage catalog, prices and promotions',                                  22),
  ('inventory_manager',   'Receive, adjust and transfer stock',                                     24),
  ('fulfilment_operator', 'Pack, ship and hand over orders',                                        26),
  ('order_manager',       'Cancel orders, create returns and request order refunds',                32),
  ('support_lead',        'Configure routing rules, SLA policies, business hours, macros, articles', 35);
