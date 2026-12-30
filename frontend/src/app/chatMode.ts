/**
 * Whether the UI offers the plain Chat mode next to Orin Code.
 *
 * This build works on projects only, so every new conversation starts in Orin Code and the Chat choice is hidden.
 * Conversations that already exist in Chat mode keep opening and working as before.
 * Build with VITE_ORIN_CHAT_MODE=on to bring the choice back.
 */
export function chatModeOffered(): boolean {
  return import.meta.env.VITE_ORIN_CHAT_MODE === 'on'
}
