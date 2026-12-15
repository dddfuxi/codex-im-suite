/** Drop the whole message rather than forwarding a partially redacted credential or command. */
export function safeFeishuPrivateText(value: string): string | undefined {
  if (typeof value !== 'string' || value.length > 4096 || !value.trim() || Buffer.byteLength(value) > 4096
    || /[\p{Cf}\p{Cs}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value)) return;
  const normalized = value.normalize('NFKC').trim();
  if (/^\s*[/!$]|[<>]|(?:[a-z][a-z0-9+.-]*:\/\/|www\.|[a-z]:[\\/]|\\\\|[\w.+-]+@[\w.-]+\.|[\w-]+\.[a-z]{2,}\/)/imu.test(normalized)
    || /(?:密[码钥]|秘[密钥]|私[钥密]|隐私|凭[据证]|授权|口令|令牌|验证码|校验码|登录码|设备码|身份证|银行卡|手机号|住址|保密|不要(?:发送|转发|同步|记录)|勿转)/u.test(normalized)
    || /(?:oauth|bearer|cookie|api[_ -]?key|password|passwd|secret|token|authorization|credential|private[_ -]?key|device[_ -]?code|session[_ -]?id|(?:^|\W)(?:pin|otp|code|key|pwd)\s*[:=]|BEGIN [A-Z ]*KEY)/iu.test(normalized)
    || /(?:confidential|do not (?:share|record|forward|sync)|机密|保密|助记词|安全码|不(?:要|可|能)外传|家庭地址|收件人|[?&](?:code|state)=)/iu.test(normalized)
    || /(?:[a-z0-9_+/-]{24,}|(?:sk|ghp|github_pat|xox[baprs])[-_][\w-]+|(?:ou|oc|om|cli)_[\w-]+|(?:\d[- ()]*){7,}|^\d{4,8}$)/iu.test(normalized)) return;
  return value.trim();
}
