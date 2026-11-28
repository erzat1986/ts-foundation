ALTER TABLE foundation.tenant ADD COLUMN description text NOT NULL DEFAULT '';
ALTER TABLE foundation.tenant ADD COLUMN order_key text NOT NULL DEFAULT '';
UPDATE foundation.tenant SET order_key=name WHERE order_key='';
