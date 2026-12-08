// 管理员退出：POST /api/admin/logout → 服务端吊销并清除 Cookie
import { handleAdminLogout } from '../../../lib/security.js';
export async function onRequest(context) {
  return handleAdminLogout(context.request, context.env);
}
