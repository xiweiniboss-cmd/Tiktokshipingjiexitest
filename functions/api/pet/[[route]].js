import { createLiveChat } from '../../../lib/live-chat.js';

const liveChat = createLiveChat('tiktok');

export async function onRequest(context) {
  const res = await liveChat.handle(context.request, context.env, context);
  return res || new Response('Not Found', { status: 404 });
}
