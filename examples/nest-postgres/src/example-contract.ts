/** 示例seed、路由和授权共同使用的稳定业务标识。 */
export const EXAMPLE_MODULE_ID = 'example-orders';
export const EXAMPLE_ROUTE_ALIAS = 'default';
export const EXAMPLE_ORDERS_RESOURCE = 'orders';
export const EXAMPLE_FILES_RESOURCE = 'files';

export const EXAMPLE_ROUTES = Object.freeze({
  orders: 'example/orders', ordersExport: 'example/orders/export', ordersBatch: 'example/orders/batch', orderById: 'example/orders/:id',
  files: 'example/files', filesExport: 'example/files/export', fileById: 'example/files/:id',
});
