-- Preserve the owner-scoped workflow for ordinary accounts that never had a role.
-- An explicit role assignment replaces this role; an empty assignment stays empty.
INSERT INTO roles (name, display_name, description, is_system, sort_order)
VALUES ('publisher', '发行商', '管理自己名下的应用、卡密和订单', 1, 15);

INSERT INTO permissions (code, name, module) VALUES
('order:view', '查看订单', 'orders'), ('order:fulfill', '订单发货', 'orders');

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r JOIN permissions p
WHERE r.name = 'publisher' AND p.code IN (
  'app:view', 'app:create', 'app:update', 'app:delete',
  'card:view', 'card:create', 'card:update', 'card:delete', 'card:disable',
  'card:unbind', 'card:export', 'card:ban', 'webhook:manage', 'webhook:view',
  'version:manage', 'dashboard:view', 'license:manage', 'license:view',
  'session:manage', 'order:view', 'order:fulfill'
);

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r JOIN permissions p
WHERE r.name IN ('operator', 'superadmin') AND p.code IN ('order:view', 'order:fulfill');

INSERT INTO admin_roles (admin_id, role_id)
SELECT a.id, r.id FROM admins a JOIN roles r ON r.name = 'publisher'
WHERE a.is_superuser = 0 AND NOT EXISTS (
  SELECT 1 FROM admin_roles ar WHERE ar.admin_id = a.id
) AND NOT EXISTS (
  SELECT 1 FROM logs l WHERE l.module = 'rbac' AND l.action = 'update_roles'
    AND l.target_type = 'admin' AND l.target_id = a.id
);
