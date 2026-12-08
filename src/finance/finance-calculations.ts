import { BadRequestException } from '@nestjs/common';
import type { UnitCode } from '@prisma/client';

export interface FinanceLineInput {
  description: string;
  quantity?: number;
  unit?: UnitCode | null;
  unitPrice?: number;
  taxRate?: number | null;
  total?: number;
}

export interface FinanceAmountsInput {
  lines?: FinanceLineInput[];
  subtotal?: number;
  tax?: number;
  ieps?: number;
  total?: number;
}

export interface FinanceComputedLine {
  description: string;
  quantity: number;
  unit: UnitCode | null;
  unitPrice: number;
  subtotal: number;
  taxRate: number | null;
  tax: number;
  total: number;
}

export interface FinanceComputedAmounts {
  subtotal: number;
  tax: number;
  ieps: number;
  total: number;
  lines: FinanceComputedLine[];
}

const round2 = (value: number) =>
  Math.round((value + Number.EPSILON) * 100) / 100;

/**
 * Normaliza los importes de un gasto/ingreso.
 *
 * Si vienen líneas, el total se calcula de ellas (cantidad × precio + IVA) y
 * se ignoran los totales manuales. Sin líneas, se acepta el total capturado y
 * se deriva el subtotal cuando falta.
 */
export function computeFinanceEntryAmounts(
  input: FinanceAmountsInput,
): FinanceComputedAmounts {
  if (input.lines?.length) {
    const lines = input.lines.map((line) => {
      const quantity = line.quantity ?? 1;
      const unitPrice = line.unitPrice ?? 0;
      const subtotal =
        line.total !== undefined && line.unitPrice === undefined
          ? line.total
          : quantity * unitPrice;
      const taxRate = line.taxRate ?? 0;
      const tax = subtotal * taxRate;
      const total = line.total ?? subtotal + tax;

      return {
        description: line.description.trim(),
        quantity,
        unit: line.unit ?? null,
        unitPrice,
        subtotal: round2(subtotal),
        taxRate,
        tax: round2(tax),
        total: round2(total),
      };
    });

    return {
      subtotal: round2(lines.reduce((sum, line) => sum + line.subtotal, 0)),
      tax: round2(lines.reduce((sum, line) => sum + line.tax, 0)),
      ieps: round2(input.ieps ?? 0),
      total: round2(
        lines.reduce((sum, line) => sum + line.total, 0) + (input.ieps ?? 0),
      ),
      lines,
    };
  }

  const tax = input.tax ?? 0;
  const ieps = input.ieps ?? 0;
  const total = input.total ?? (input.subtotal ?? 0) + tax + ieps;
  const subtotal = input.subtotal ?? total - tax - ieps;

  if (total <= 0) {
    throw new BadRequestException('El total debe ser mayor a 0');
  }

  if (subtotal < 0) {
    throw new BadRequestException('El total no cubre el IVA y el IEPS');
  }

  return {
    subtotal: round2(subtotal),
    tax: round2(tax),
    ieps: round2(ieps),
    total: round2(total),
    lines: [],
  };
}
