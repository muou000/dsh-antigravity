import { LlmError } from '@deepseek-ai/dsh-llm'

// Only direct, self-contained requests qualify for a paid one-image call. A
// narrower grammar is intentional: the explicit command is always available.
const direct = [
  /^(?:画|绘制)一?[张幅只朵匹条座辆]\s*\S/u,
  /^(?:生成|制作)一?[张幅][^，。！？：:\n]{0,60}(?:图片|图像|插画|海报|头像|照片|壁纸|图)(?:$|[，。！、：:,.!\s])/u,
  /^(?:draw|paint)\s+(?:me\s+)?(?:an?|one)\s+\w/iu,
  /^(?:generate|create|make)\s+(?:me\s+)?(?:an?|one)\s+(?:image|picture|illustration|poster|portrait|photo|painting|wallpaper)(?:\s+(?:of|depicting|showing|featuring)\s+\S|\s*:\s*\S)/iu,
]
const needsChat = [
  /[?？`\r\n]|https?:\/\/|\.(?:png|jpe?g|webp|gif|svg)\b/iu,
  /附件|参考|原图|上图|下图|这张|那张|之前|上次|上一张|上面|刚才|刚刚|修改|重绘|提示词|代码|脚本|流程图|图表|示意图|的(?:步骤|方法|教程)|先不要|保存到|然后|接着|分别|(?:并且|并|再|同时)(?:写|画|生成|制作|给|保存|解释|说明|输出|提供)|[两二三四五六七八九十几多\d]+[张幅版]|吗[。！!]?$/u,
  /\b(?:attached|previous|earlier|above|this|that|reference|same|edit|redraw|prompt|code|script|diagram|flowchart|chart|mermaid|svg|ascii|conclusion|comparison|distinction|then|also|images|pictures|versions|variants)\b|\bdraw\s+(?:one|a)\s+(?:random\b|card\s+from\b)|\band\s+(?:write|explain|generate|create|draw|paint|make|save|send|provide|describe|give)\b/iu,
]
function standalone(text) {
  const request = text.replace(/^(?:请(?:你)?\s*)?(?:(?:帮|给|替)我\s*)?/u, '').replace(/^please\s+/iu, '')
  return direct.some(pattern => pattern.test(request)) && !needsChat.some(pattern => pattern.test(request))
}

// Ignore producer reminders and never replay a paid request after a tool or assistant reply.
export function imageRequest(options) {
  if (options.purpose) return
  const messages = options.messages ?? []
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.role === 'assistant' || message.role === 'tool') return
    if (message.role !== 'user' || (message.source && message.source.kind !== 'user')) continue
    const first = message.content?.[0]
    if (first?.type !== 'text') return
    const text = first.text.trim()
    const match = /^(?:\/(?:image|生图)(?=\s|$)\s*|生图\s*[：:]\s*)/iu.exec(text)
    if (!match) return message.content.length === 1 && standalone(text) ? text : undefined
    if (message.content.some(block => block.type !== 'text')) {
      throw new LlmError('生图指令目前接受文字描述。 Image generation requires a text-only description.', 'INVALID_IMAGE_PROMPT')
    }
    const description = [text.slice(match[0].length), ...message.content.slice(1).map(block => block.text)].join('\n').trim()
    if (!description) throw new LlmError('请在生图指令后描述画面，例如「生图：白底红圆」。 Add a description after /image.', 'INVALID_IMAGE_PROMPT')
    return description
  }
}
