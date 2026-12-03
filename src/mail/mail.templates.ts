import {
  normalizeHexColor,
  readableForeground,
  type MailBrand,
} from './mail.brand';

interface BaseTemplate {
  title: string;
  intro: string;
  body: string;
  /** Nota opcional (por ejemplo, avisos de seguridad). */
  note?: string;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeAttribute(value: string): string {
  return escapeHtml(value);
}

function layout(brand: MailBrand, { title, intro, body, note }: BaseTemplate): string {
  return `<!doctype html>
<html lang="es">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(title)}</title>
  </head>
  <body style="margin:0;padding:24px 12px;background:#f4f6f8;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;color:#1c1c1c">
    <div style="max-width:520px;margin:0 auto;background:#ffffff;border-top:4px solid ${brand.color};border-radius:14px;overflow:hidden">
      <div style="padding:32px">
        <p style="margin:0 0 24px;font-size:15px;font-weight:700;letter-spacing:0.02em;color:${brand.color}">${escapeHtml(brand.name)}</p>
        <h1 style="margin:0 0 12px;font-size:22px;line-height:1.3;color:#111111">${escapeHtml(title)}</h1>
        <p style="margin:0 0 20px;line-height:1.6;color:#444444">${escapeHtml(intro)}</p>
        ${body}
        ${
          note
            ? `<p style="margin:20px 0 0;font-size:13px;line-height:1.5;color:#666666">${escapeHtml(note)}</p>`
            : ''
        }
        <hr style="margin:28px 0 16px;border:none;border-top:1px solid #e5e7eb" />
        <p style="margin:0;font-size:12px;color:#777777">${escapeHtml(brand.name)} · Sistema interno</p>
      </div>
    </div>
  </body>
</html>`;
}

function codeBlock(code: string): string {
  return `<div style="margin:0 0 20px;padding:16px;border-radius:10px;background:#f1f5f9;text-align:center">
    <span style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:28px;font-weight:600;letter-spacing:6px">${escapeHtml(code)}</span>
  </div>`;
}

function messageBlock(message: string): string {
  return `<p style="margin:0 0 20px;padding:14px 16px;border-radius:10px;background:#f1f5f9;line-height:1.5;color:#444444">${escapeHtml(message)}</p>`;
}

function actionLink(brand: MailBrand, url: string, label: string): string {
  return `<p style="margin:0 0 14px;text-align:center">
    <a href="${escapeAttribute(url)}" style="display:inline-block;padding:12px 22px;border-radius:10px;background:${brand.color};color:${readableForeground(brand.color)};font-weight:600;text-decoration:none">${escapeHtml(label)}</a>
  </p>`;
}

function fallbackLink(brand: MailBrand, url: string, label: string): string {
  return `<p style="margin:0 0 20px;text-align:center;font-size:13px;line-height:1.5;color:#666666">
    Si el botón no funciona, <a href="${escapeAttribute(url)}" style="color:${brand.color};text-decoration:underline">${escapeHtml(label)}</a>.
  </p>`;
}

export function verificationEmail(brand: MailBrand, url?: string) {
  const subject = `Verifica tu correo | ${brand.name}`;
  const text = url
    ? `Verifica tu correo en ${brand.name}:\n${url}\n\nEl enlace caduca en 24 horas.`
    : `Solicitaste verificar tu correo en ${brand.name}. Abre la aplicación para generar un enlace nuevo.`;

  return {
    subject,
    text,
    html: layout(brand, {
      title: 'Verifica tu correo',
      intro: `Confirma tu dirección de correo en ${brand.name}. El enlace caduca en 24 horas.`,
      body: url
        ? `${actionLink(brand, url, 'Verificar mi correo')}${fallbackLink(
            brand,
            url,
            'verifica tu correo desde este enlace',
          )}`
        : messageBlock(
            'No pudimos generar el enlace de verificación. Abre la aplicación e inténtalo de nuevo.',
          ),
    }),
  };
}

export function passwordResetEmail(
  brand: MailBrand,
  expiresInMinutes: number,
  url?: string,
) {
  const subject = `Recupera tu contraseña | ${brand.name}`;
  const text = url
    ? `Restablece tu contraseña en ${brand.name}:\n${url}\n\nEl enlace caduca en ${expiresInMinutes} minutos.`
    : `Solicitaste restablecer tu contraseña en ${brand.name}. Abre la aplicación para generar un enlace nuevo.`;

  return {
    subject,
    text,
    html: layout(brand, {
      title: 'Restablece tu contraseña',
      intro: `Elige una nueva contraseña en ${brand.name}. El enlace caduca en ${expiresInMinutes} minutos. Si no lo solicitaste, ignora este correo.`,
      body: url
        ? `${actionLink(brand, url, 'Elegir nueva contraseña')}${fallbackLink(
            brand,
            url,
            'restablece tu contraseña desde este enlace',
          )}`
        : messageBlock(
            'No pudimos generar el enlace de recuperación. Abre la aplicación e inténtalo de nuevo.',
          ),
    }),
  };
}

export function twoFactorEmail(
  brand: MailBrand,
  code: string,
  purpose: 'LOGIN' | 'ENABLE',
) {
  const isLogin = purpose === 'LOGIN';
  const subject = isLogin
    ? `Tu código de acceso | ${brand.name}`
    : `Activa la verificación en dos pasos | ${brand.name}`;
  const text = `Tu código de ${isLogin ? 'acceso' : 'activación'} en ${brand.name} es ${code}. Caduca en 10 minutos.`;

  return {
    subject,
    text,
    html: layout(brand, {
      title: isLogin ? 'Código de acceso' : 'Activa la verificación en dos pasos',
      intro: isLogin
        ? `Alguien está iniciando sesión en tu cuenta de ${brand.name}. Introduce este código para continuar. Caduca en 10 minutos.`
        : `Introduce este código para activar la verificación en dos pasos de ${brand.name}. Caduca en 10 minutos.`,
      body: codeBlock(code),
      note: 'Si no reconoces esta actividad, cambia tu contraseña de inmediato.',
    }),
  };
}

export function passwordChangedEmail(brand: MailBrand) {
  const subject = `Tu contraseña cambió | ${brand.name}`;
  const text = `La contraseña de tu cuenta en ${brand.name} cambió y se cerraron todas las sesiones activas.`;

  return {
    subject,
    text,
    html: layout(brand, {
      title: 'Contraseña actualizada',
      intro: `La contraseña de tu cuenta en ${brand.name} cambió y cerramos todas las sesiones activas. Si no fuiste tú, contacta al administrador inmediatamente.`,
      body: '',
    }),
  };
}

/** Aviso de un inicio de sesión desde una IP o dispositivo nuevo. */
export function loginAlertEmail(
  brand: MailBrand,
  input: {
    ip?: string | null;
    userAgent?: string | null;
    at?: Date;
  },
) {
  const at = input.at ?? new Date();
  const date = new Intl.DateTimeFormat('es-MX', {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(at);
  const ip = input.ip?.trim() || 'IP desconocida';
  const device = input.userAgent?.trim() || 'Dispositivo desconocido';
  const text = [
    `Detectamos un inicio de sesión en tu cuenta de ${brand.name}.`,
    '',
    `Fecha: ${date}`,
    `IP: ${ip}`,
    `Dispositivo: ${device}`,
    '',
    'Si no fuiste tú, cambia tu contraseña de inmediato.',
  ].join('\n');

  return {
    subject: `Nuevo inicio de sesión | ${brand.name}`,
    text,
    html: layout(brand, {
      title: 'Nuevo inicio de sesión',
      intro:
        'Detectamos un inicio de sesión desde una IP o dispositivo distinto al anterior.',
      body: `
        <ul style="margin:0 0 20px;padding-left:20px;line-height:1.7">
          <li><strong>Fecha:</strong> ${escapeHtml(date)}</li>
          <li><strong>IP:</strong> ${escapeHtml(ip)}</li>
          <li><strong>Dispositivo:</strong> ${escapeHtml(device)}</li>
        </ul>
      `,
      note: 'Si no reconoces esta actividad, cambia tu contraseña de inmediato.',
    }),
  };
}

/** Invitación de un negocio a su equipo en Mishef. */
export function invitationEmail(
  brand: MailBrand,
  input: {
    organizationName: string;
    username: string;
    url: string;
    expiresInDays: number;
    accentColor?: string | null;
  },
) {
  const accent = normalizeHexColor(input.accentColor) ?? brand.color;
  const accentBrand: MailBrand = { ...brand, color: accent };
  const subject = `${input.organizationName} te invitó a ${brand.name}`;
  const text = [
    `${input.organizationName} te invitó a su equipo en ${brand.name}.`,
    '',
    `Tu usuario será: ${input.username}`,
    `Acepta la invitación aquí: ${input.url}`,
    '',
    `El enlace caduca en ${input.expiresInDays} días.`,
  ].join('\n');

  return {
    subject,
    text,
    html: layout(accentBrand, {
      title: `Te invitaron a ${input.organizationName}`,
      intro: `${input.organizationName} te agregó a su equipo en ${brand.name}, el punto de venta para cafeterías y restaurantes.`,
      body: `
        <p style="margin:0 0 20px;line-height:1.6;color:#444444">
          Tu usuario será <strong>${escapeHtml(input.username)}</strong>. Podrás
          elegir tu contraseña al aceptar.
        </p>
        ${actionLink(accentBrand, input.url, 'Aceptar invitación')}
      `,
      note: `El enlace caduca en ${input.expiresInDays} días. Si no esperabas esta invitación, ignora este correo.`,
    }),
  };
}
