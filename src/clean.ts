const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/g

export const cleanText = (text: string): string => text.replace(/\r\n?/g, '\n').replace(/\t/g, '  ').replace(/`/g, "'").replace(HIDDEN, '')

export const oneLine = (text: string): string => cleanText(text).replace(/\s+/g, ' ').trim()
