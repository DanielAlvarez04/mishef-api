import {
  CashMovementType,
  PaymentMethod,
  PaymentStatus,
} from '@prisma/client';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

/**
 * Datos congelados de un corte parcial.
 *
 * Se guarda el resumen y los movimientos tal como estaban al contar, para que
 * el ticket y el PDF no cambien con cobros posteriores del mismo turno.
 */
export interface CashCutSnapshot {
  session: {
    id: string;
    branchName: string | null;
    openedAt: string;
    openingFloat: number;
    openedBy: {
      id: string;
      name: string | null;
      username: string | null;
    } | null;
  };
  summary: {
    sales: number;
    tips: number;
    count: number;
    expectedCash: number;
    cash: {
      openingFloat: number;
      sales: number;
      withdrawals: number;
      expenses: number;
      deposits: number;
      expected: number;
      counted: number | null;
      difference: number | null;
    };
    byMethod: Array<{
      method: PaymentMethod;
      status: PaymentStatus;
      total: number;
      tips: number;
      count: number;
    }>;
    byUser: Array<{
      userId: string | null;
      name: string;
      username: string | null;
      total: number;
      tips: number;
      count: number;
      refunds: number;
    }>;
  };
  movements: Array<{
    id: string;
    type: CashMovementType;
    amount: number;
    reason: string;
    createdAt: string;
    user: {
      id: string;
      name: string | null;
      username: string | null;
    } | null;
  }>;
  pendingReviewCount: number;
  generatedAt: string;
}

export interface CashCutTicketInput {
  cut: {
    id: string;
    countedCash: number;
    expectedCash: number;
    difference: number;
    notes: string | null;
    createdAt: string;
    user: {
      name: string | null;
      username: string | null;
    } | null;
  };
  snapshot: CashCutSnapshot;
  business: {
    name: string;
    rfc: string | null;
    address: string | null;
    branchName: string | null;
    branchAddress: string | null;
  };
}

const WIDTH = 32;

const PAYMENT_METHOD_LABELS: Record<PaymentMethod, string> = {
  CASH: 'Efectivo',
  CARD: 'Tarjeta',
  TRANSFER: 'Transferencia',
  MERCADO_PAGO_POINT: 'Point',
  MERCADO_PAGO_LINK: 'Link',
  CASHBACK: 'Cashback',
};

const MOVEMENT_LABELS: Record<CashMovementType, string> = {
  WITHDRAWAL: 'Retiro',
  DEPOSIT: 'Ingreso',
  EXPENSE: 'Gasto',
  ADJUSTMENT: 'Ajuste',
};

function money(value: number): string {
  return `$${Number(value).toFixed(2)}`;
}

function signedMoney(value: number): string {
  return `${value > 0 ? '+' : ''}${money(value)}`;
}

function center(text: string): string {
  const clean = text.slice(0, WIDTH);
  const left = Math.max(0, Math.floor((WIDTH - clean.length) / 2));
  return `${' '.repeat(left)}${clean}`;
}

function divider(): string {
  return '-'.repeat(WIDTH);
}

function row(label: string, value: string): string {
  const right = value.slice(0, WIDTH);
  const left = label.slice(0, Math.max(0, WIDTH - right.length - 1));
  return `${left}${' '.repeat(Math.max(1, WIDTH - left.length - right.length))}${right}`;
}

function userName(
  user: { name: string | null; username: string | null } | null,
): string {
  return user?.name?.trim() || user?.username?.trim() || 'Sin usuario';
}

function movementTypeLabel(type: CashMovementType): string {
  return MOVEMENT_LABELS[type] ?? type;
}

function dateLabel(value: string): string {
  const date = new Date(value);

  if (Number.isNaN(date.getTime())) return value;

  return new Intl.DateTimeFormat('es-MX', {
    dateStyle: 'short',
    timeStyle: 'short',
    timeZone: 'America/Mexico_City',
  }).format(date);
}

/** Líneas de ancho fijo (32 columnas) para Point y para el PDF. */
export function buildCashCutLines(input: CashCutTicketInput): string[] {
  const { cut, snapshot, business } = input;
  const cash = snapshot.summary.cash;
  const lines: string[] = [];

  lines.push(center(business.name));
  if (business.branchName) lines.push(center(business.branchName));
  if (business.rfc) lines.push(center(`RFC ${business.rfc}`));
  if (business.branchAddress || business.address) {
    lines.push(center((business.branchAddress ?? business.address)!.slice(0, WIDTH)));
  }
  lines.push(divider());
  lines.push(center('CORTE DE CAJA PARCIAL'));
  lines.push(center('LA CAJA SIGUE ABIERTA'));
  lines.push(divider());
  lines.push(`Fecha: ${dateLabel(cut.createdAt)}`);
  lines.push(`Generado por: ${userName(cut.user)}`);
  lines.push(`Turno: ${snapshot.session.id.slice(-8)}`);
  lines.push(divider());

  lines.push(row('Fondo inicial', money(cash.openingFloat)));
  lines.push(row('Ventas efectivo', money(cash.sales)));
  if (cash.deposits !== 0) {
    lines.push(row('Ingresos/ajustes', money(cash.deposits)));
  }
  if (cash.withdrawals !== 0) {
    lines.push(row('Retiros', `-${money(cash.withdrawals)}`));
  }
  if (cash.expenses !== 0) {
    lines.push(row('Gastos', `-${money(cash.expenses)}`));
  }
  lines.push(divider());
  lines.push(row('Efectivo esperado', money(cut.expectedCash)));
  lines.push(row('Efectivo contado', money(cut.countedCash)));
  lines.push(row('Diferencia', signedMoney(cut.difference)));

  const confirmedMethods = snapshot.summary.byMethod.filter(
    (row) => row.status === PaymentStatus.CONFIRMED,
  );

  if (confirmedMethods.length > 0) {
    lines.push(divider());
    lines.push('POR METODO');
    for (const method of confirmedMethods) {
      lines.push(
        row(
          `${PAYMENT_METHOD_LABELS[method.method] ?? method.method} (${method.count})`,
          money(method.total),
        ),
      );
    }
  }

  if (snapshot.summary.byUser.length > 0) {
    lines.push(divider());
    lines.push('POR USUARIO');
    for (const user of snapshot.summary.byUser) {
      const label = user.name || user.username || 'Sin usuario';
      lines.push(label.slice(0, WIDTH));
      lines.push(
        row(
          `  Cobros: ${user.count}`,
          `${money(user.total)}${user.tips > 0 ? ` + ${money(user.tips)} prop.` : ''}`,
        ),
      );
      if (user.refunds > 0) {
        lines.push(`  Reembolsos: ${user.refunds}`);
      }
    }
  }

  if (snapshot.movements.length > 0) {
    lines.push(divider());
    lines.push('MOVIMIENTOS');
    for (const movement of snapshot.movements) {
      lines.push(
        row(
          `${movementTypeLabel(movement.type)} · ${userName(movement.user)}`,
          `${movement.type === CashMovementType.WITHDRAWAL || movement.type === CashMovementType.EXPENSE ? '-' : '+'}${money(movement.amount)}`,
        ),
      );
      if (movement.reason.trim()) {
        lines.push(`  ${movement.reason.trim()}`.slice(0, WIDTH));
      }
    }
  }

  if (snapshot.pendingReviewCount > 0) {
    lines.push(divider());
    lines.push(`Pagos por conciliar: ${snapshot.pendingReviewCount}`);
    lines.push('No se incluyen en este corte.');
  }

  if (cut.notes?.trim()) {
    lines.push(divider());
    lines.push('NOTAS');
    for (const noteLine of cut.notes.trim().split(/\r?\n/)) {
      lines.push(noteLine.slice(0, WIDTH));
    }
  }

  lines.push(divider());
  lines.push(center('Generado automaticamente'));
  lines.push(center('Mishef'));

  return lines;
}

/** Contenido con etiquetas para la impresión custom de Point. */
export function cashCutPointText(lines: string[]): string {
  const content = lines
    .map((line) =>
      line.includes('CORTE DE CAJA PARCIAL') ? `{b}${line}{/b}` : line,
    )
    .join('{br}');

  if (content.length <= 4096) return content;

  return `${content.slice(0, 4000)}{br}(Detalle completo en el PDF)`;
}

/** PDF tipo ticket (80 mm) con las mismas líneas del corte. */
export async function cashCutPdf(lines: string[]): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Courier);
  const pageWidth = 226.77;
  const pageHeight = 600;
  const margin = 16;
  const fontSize = 8;
  const lineHeight = 10;
  const maxLines = Math.max(
    1,
    Math.floor((pageHeight - margin * 2) / lineHeight),
  );

  for (let start = 0; start < lines.length; start += maxLines) {
    const page = doc.addPage([pageWidth, pageHeight]);
    const chunk = lines.slice(start, start + maxLines);

    chunk.forEach((line, index) => {
      page.drawText(line, {
        x: margin,
        y: pageHeight - margin - (index + 1) * lineHeight,
        size: fontSize,
        font,
        color: rgb(0, 0, 0),
      });
    });
  }

  return Buffer.from(await doc.save());
}
