-- Deactivate referenced ad-hoc "Custom <N> credits" topup_packages rows and delete unreferenced ones
UPDATE topup_packages tp
SET is_active = false
WHERE tp.id <> 1
  AND tp.package_name ILIKE 'Custom % credits'
  AND tp.is_active = true
  AND EXISTS (
    SELECT 1 FROM payment_orders po WHERE po.package_id = tp.id
  );

DELETE FROM topup_packages tp
WHERE tp.id <> 1
  AND tp.package_name ILIKE 'Custom % credits'
  AND NOT EXISTS (
    SELECT 1 FROM payment_orders po WHERE po.package_id = tp.id
  );
