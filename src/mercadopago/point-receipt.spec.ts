import {
  buildPointReceipt,
  defaultReceiptTemplate,
  receiptTemplateSchema,
  renderReceiptPreviewHtml,
  renderReceiptText,
  type PointReceiptInput,
} from './point-receipt';

const base: PointReceiptInput = {
  organizationName: 'Naranja Pimienta',
  organizationAddress: 'Calle Demo 123, CDMX',
  organizationRfc: 'XAXX010101000',
  branchName: 'Sucursal Centro',
  branchAddress: null,
  currency: 'MXN',
  order: {
    ticketNumber: 42,
    ticketUid: '20261124042',
    tableNumber: '4',
    partySize: 2,
    isTakeaway: false,
    channel: 'DINE_IN',
    customerName: 'Ana',
    servedByName: 'Ana',
    issuedAt: new Date('2026-11-24T19:45:00Z'),
    subtotal: '103.45',
    taxTotal: '16.55',
    pricesIncludeTax: true,
    discountTotal: '0.00',
    deliveryFee: '0.00',
    total: '120.00',
    items: [
      {
        name: 'Tacos al pastor',
        variant: 'Orden',
        quantity: 2,
        subtotal: '120.00',
        taxAmount: '16.55',
      },
    ],
    payments: [
      {
        method: 'CASH',
        amount: '120.00',
        tipAmount: '20.00',
      },
    ],
  },
};

describe('buildPointReceipt', () => {
  it('incluye negocio, ticket, productos, total y pago', () => {
    const content = buildPointReceipt(base);

    expect(content).toContain('NARANJA PIMIENTA');
    expect(content).toContain('Sucursal Centro');
    expect(content).toContain('RFC: XAXX010101000');
    expect(content).toContain('Ticket #042');
    expect(content).toContain('2 x Tacos al pastor Orden');
    expect(content).toContain('TOTAL COBRADO');
    expect(content).toContain('Propina');
    expect(content).toContain('PAGOS');
    expect(content).toContain('Efectivo');
    expect(content).toContain('ID Ticket: 20261124042');
    expect(content).toContain('Atendido por: Ana');
    expect(content).not.toContain('#20261124042');
    expect(content).toContain('Gracias por su visita');
  });

  it('respeta el mínimo y el máximo de contenido de Mercado Pago', () => {
    const content = buildPointReceipt(base);

    expect(content.length).toBeGreaterThanOrEqual(100);
    expect(content.length).toBeLessThanOrEqual(4096);
  });

  it('no excede las 32 columnas visibles del papel', () => {
    const content = buildPointReceipt(base);

    for (const line of content.split('{br}')) {
      const visible = line.replace(/\{[^}]*\}/g, '');
      expect(visible.length).toBeLessThanOrEqual(32);
    }
  });

  it('arma las líneas con espacios y sin etiquetas de alineación', () => {
    const content = buildPointReceipt(base);
    const lines = content
      .split('{br}')
      .map((line) => line.replace(/\{[^}]*\}/g, ''));

    expect(content).not.toContain('{left}');
    const nonMeta = content
      .split('{br}')
      .filter(
        (line) =>
          !line.includes('ID Ticket:') &&
          !line.includes('Atendido por:'),
      )
      .join('{br}');
    expect(nonMeta).not.toContain('{center}');

    expect(lines).toContain(
      'Mesa 4 - 2 personas'.padEnd(32, ' '),
    );
    expect(lines).toContain('Cliente: Ana'.padEnd(32, ' '));
    expect(lines).toContain('PRODUCTOS'.padEnd(32, ' '));

    const subtotal = lines.find((line) => line.startsWith('Subtotal'));
    expect(subtotal).toBeDefined();
    expect(subtotal?.endsWith('$103.45')).toBe(true);
    expect(subtotal?.length).toBe(32);

    const tax = lines.find((line) => line.startsWith('IVA'));
    expect(tax).toBeDefined();
    expect(tax?.endsWith('$16.55')).toBe(true);
    expect(tax?.length).toBe(32);
  });

  it('muestra la sucursal aunque se llame igual que el negocio', () => {
    const content = buildPointReceipt({
      ...base,
      branchName: 'Naranja Pimienta',
      organizationRfc: null,
    });
    const lines = content
      .split('{br}')
      .map((line) => line.replace(/\{[^}]*\}/g, ''));

    expect(lines.some((line) => line.trim() === 'Naranja Pimienta')).toBe(
      true,
    );
    expect(content).not.toContain('RFC:');
  });

  it('agrupa artículos iguales de distintas rondas', () => {
    const content = buildPointReceipt({
      ...base,
      order: {
        ...base.order,
        items: [
          {
            name: 'Café',
            variant: 'Latte',
            quantity: 1,
            subtotal: '50.00',
            taxAmount: '0.00',
          },
          {
            name: 'Café',
            variant: 'Latte',
            quantity: 2,
            subtotal: '100.00',
            taxAmount: '0.00',
          },
          {
            name: 'Café',
            variant: 'Americano',
            quantity: 1,
            subtotal: '40.00',
            taxAmount: '0.00',
          },
        ],
        payments: [
          { method: 'CARD', amount: '190.00', tipAmount: '0.00' },
        ],
      },
    });
    const lines = content
      .split('{br}')
      .map((line) => line.replace(/\{[^}]*\}/g, ''));
    const latte = lines.find((line) => line.startsWith('3 x Café Latte'));

    expect(latte).toBeDefined();
    expect(latte?.endsWith('$150.00')).toBe(true);
    expect(lines.some((line) => line.startsWith('2 x Café Latte'))).toBe(false);
    expect(
      lines.some(
        (line) => line.startsWith('1 x Café Americano') && line.endsWith('$40.00'),
      ),
    ).toBe(true);
  });

  it('sugiere propina cuando la cuenta de mesa todavía no tiene pagos', () => {
    const content = buildPointReceipt({
      ...base,
      order: {
        ...base.order,
        subtotal: '172.41',
        taxTotal: '27.59',
        total: '200.00',
        payments: [],
      },
    });
    const lines = content
      .split('{br}')
      .map((line) => line.replace(/\{[^}]*\}/g, ''));

    expect(lines).toContain('Propina sugerida'.padEnd(32));
    expect(lines.find((line) => line.startsWith('10%'))?.endsWith('$20.00')).toBe(
      true,
    );
    expect(lines.find((line) => line.startsWith('15%'))?.endsWith('$30.00')).toBe(
      true,
    );
    expect(lines.find((line) => line.startsWith('20%'))?.endsWith('$40.00')).toBe(
      true,
    );

    const total = lines.find((line) => line.startsWith('TOTAL'));
    expect(total?.endsWith('$200.00')).toBe(true);
    expect(total?.startsWith('TOTAL COBRADO')).toBe(false);
    expect(content).not.toContain('PAGOS');
    expect(lines.at(-1)).toContain('Atendido por: Ana');
  });

  it('no sugiere propina si la cuenta ya tiene pagos o propina', () => {
    const withTip = buildPointReceipt({
      ...base,
      order: {
        ...base.order,
        payments: [
          { method: 'CASH', amount: '120.00', tipAmount: '20.00' },
        ],
      },
    });
    const withoutTip = buildPointReceipt({
      ...base,
      order: {
        ...base.order,
        payments: [
          { method: 'CARD', amount: '120.00', tipAmount: '0.00' },
        ],
      },
    });

    expect(withTip).not.toContain('Propina sugerida');
    expect(withoutTip).not.toContain('Propina sugerida');
    expect(withoutTip).toContain('PAGOS');
    expect(withoutTip).toContain('Tarjeta');
  });

  it('en ventanilla pagada muestra Pagos y no propina sugerida', () => {
    const content = buildPointReceipt({
      ...base,
      order: {
        ...base.order,
        channel: 'COUNTER',
        isTakeaway: true,
        tableNumber: null,
        payments: [
          { method: 'CARD', amount: '120.00', tipAmount: '0.00' },
        ],
      },
    });

    expect(content).toContain('PAGOS');
    expect(content).toContain('Tarjeta');
    expect(content).not.toContain('Propina sugerida');
  });

  it('agrupa los pagos por método en una sola línea', () => {
    const content = buildPointReceipt({
      ...base,
      order: {
        ...base.order,
        payments: [
          { method: 'CASH', amount: '60.00', tipAmount: '0.00' },
          { method: 'CASH', amount: '40.00', tipAmount: '0.00' },
          { method: 'CARD', amount: '20.00', tipAmount: '0.00' },
        ],
      },
    });
    const lines = content
      .split('{br}')
      .map((line) => line.replace(/\{[^}]*\}/g, ''));

    const cashLines = lines.filter((line) => line.startsWith('Efectivo'));
    const cardLines = lines.filter((line) => line.startsWith('Tarjeta'));

    expect(cashLines).toHaveLength(1);
    expect(cashLines[0].endsWith('$100.00')).toBe(true);
    expect(cardLines).toHaveLength(1);
    expect(cardLines[0].endsWith('$20.00')).toBe(true);
  });

  it('muestra ID Ticket y Atendido por debajo del pie, en pequeño', () => {
    const content = buildPointReceipt(base);

    expect(content).toContain(
      '{center}{s}ID Ticket: 20261124042{/s}{/center}',
    );
    expect(content).toContain(
      '{center}{s}Atendido por: Ana{/s}{/center}',
    );

    const lines = content
      .split('{br}')
      .map((line) => line.replace(/\{[^}]*\}/g, ''));
    const footerIndex = lines.findIndex((line) =>
      line.includes('Gracias por su visita'),
    );
    const uidIndex = lines.findIndex((line) => line.includes('ID Ticket:'));
    const servedIndex = lines.findIndex((line) =>
      line.includes('Atendido por:'),
    );

    expect(footerIndex).toBeGreaterThanOrEqual(0);
    expect(footerIndex).toBeLessThan(uidIndex);
    expect(uidIndex).toBeLessThan(servedIndex);
  });

  it('omite el bloque de identificación si el admin lo apaga', () => {
    const template = defaultReceiptTemplate();
    template.blocks = template.blocks.map((block) =>
      block.type === 'meta' ? { ...block, enabled: false } : block,
    );

    const result = renderReceiptText(template, base);

    expect(result.content).not.toContain('ID Ticket:');
    expect(result.content).not.toContain('Atendido por:');
  });

  it('desglosa subtotal sin IVA, IVA, descuento, propina y total', () => {
    const content = buildPointReceipt({
      ...base,
      order: {
        ...base.order,
        subtotal: '155.17',
        taxTotal: '24.83',
        discountTotal: '20.00',
        total: '180.00',
        payments: [
          { method: 'CASH', amount: '180.00', tipAmount: '10.00' },
        ],
      },
    });
    const lines = content
      .split('{br}')
      .map((line) => line.replace(/\{[^}]*\}/g, ''));
    const find = (prefix: string) => {
      const line = lines.find((entry) => entry.startsWith(prefix));
      expect(line).toBeDefined();
      return line as string;
    };

    expect(find('Subtotal').endsWith('$175.17')).toBe(true);
    expect(find('IVA').endsWith('$24.83')).toBe(true);
    expect(find('Descuento').endsWith('-$20.00')).toBe(true);
    expect(find('Propina').endsWith('$10.00')).toBe(true);
    expect(find('TOTAL COBRADO').endsWith('$190.00')).toBe(true);

    // Orden fiscal: subtotal, IVA, descuento, propina y total.
    const order = ['Subtotal', 'IVA', 'Descuento', 'Propina', 'TOTAL COBRADO'].map(
      (prefix) => lines.indexOf(find(prefix)),
    );
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('agrega el descuento a las plantillas guardadas sin ese campo', () => {
    const legacy = { ...defaultReceiptTemplate(), version: 1 as const };
    legacy.blocks = legacy.blocks.map((block) =>
      block.type === 'totals'
        ? {
            ...block,
            fields: ['subtotal', 'tax', 'delivery', 'tip', 'total'],
          }
        : block,
    );

    const parsed = receiptTemplateSchema.parse(legacy);
    const totals = parsed.blocks.find((block) => block.type === 'totals');

    expect(parsed.version).toBe(6);
    expect(totals?.type).toBe('totals');
    expect(totals?.type === 'totals' ? totals.fields : []).toEqual([
      'subtotal',
      'tax',
      'discount',
      'delivery',
      'tip',
      'total',
    ]);
  });

  it('agrega Pagos a una plantilla versión 4 sin duplicar la propina', () => {
    const legacy = defaultReceiptTemplate();
    const withoutPayments = {
      ...legacy,
      version: 4 as const,
      blocks: legacy.blocks.filter((block) => block.type !== 'payments'),
    };

    const parsed = receiptTemplateSchema.parse(withoutPayments);
    const types = parsed.blocks.map((block) => block.type);

    expect(parsed.version).toBe(6);
    expect(types).toContain('payments');
    expect(types).toContain('tipSuggestions');
    expect(types.indexOf('payments')).toBeLessThan(
      types.indexOf('tipSuggestions'),
    );
    expect(types.filter((type) => type === 'payments')).toHaveLength(1);
    expect(types.filter((type) => type === 'tipSuggestions')).toHaveLength(1);
  });

  it('respeta una plantilla versión 2 que apaga el descuento', () => {
    const template = defaultReceiptTemplate();
    template.blocks = template.blocks.map((block) =>
      block.type === 'totals'
        ? {
            ...block,
            fields: ['subtotal', 'tax', 'delivery', 'tip', 'total'],
          }
        : block,
    );

    const parsed = receiptTemplateSchema.parse(template);
    const totals = parsed.blocks.find((block) => block.type === 'totals');

    expect(totals?.type === 'totals' ? totals.fields : []).not.toContain(
      'discount',
    );
  });

  it('quita llaves de los nombres para no romper las etiquetas', () => {
    const content = buildPointReceipt({
      ...base,
      order: {
        ...base.order,
        customerName: 'Ana {b}',
        items: [
          {
            name: 'Combo {w}',
            variant: null,
            quantity: 1,
            subtotal: '50.00',
            taxAmount: '0.00',
          },
        ],
      },
    });

    expect(content).toContain('Combo w');
    expect(content).toContain('Cliente: Ana b');
    expect(content).not.toContain('Combo {w}');
  });

  it('no excede el límite con una cuenta muy larga', () => {
    const items = Array.from({ length: 200 }, (_, index) => ({
      name: `Producto con un nombre bastante largo ${index}`,
      variant: null,
      quantity: 1,
      subtotal: '10.00',
      taxAmount: '0.00',
    }));
    const content = buildPointReceipt({
      ...base,
      order: {
        ...base.order,
        items,
        total: '2000.00',
        subtotal: '2000.00',
        payments: [
          { method: 'CASH', amount: '2000.00', tipAmount: '0.00' },
        ],
      },
    });

    expect(content.length).toBeLessThanOrEqual(4096);
    expect(content).toContain('... y');
  });

  it('respeta los campos desactivados de la plantilla', () => {
    const template = defaultReceiptTemplate();
    template.blocks = template.blocks
      .map((block) => {
        if (block.type === 'order') {
          return { ...block, fields: ['place'] as const };
        }

        if (block.type === 'totals') {
          return { ...block, fields: ['subtotal', 'total'] as const };
        }

        return block;
      })
      .map((block) =>
        block.type === 'order'
          ? { ...block, fields: [...block.fields] }
          : block.type === 'totals'
            ? { ...block, fields: [...block.fields] }
            : block
      );

    const result = renderReceiptText(template, base);

    expect(result.content).not.toContain('Cliente:');
    expect(result.content).not.toContain('IVA');
    expect(result.content).not.toContain('Propina');
  });

  it('no incluye el logo en el texto y avisa de caracteres no soportados', () => {
    const template = { ...defaultReceiptTemplate(), printLogo: true };
    const result = renderReceiptText(template, {
      ...base,
      order: { ...base.order, customerName: 'Ana 😀' },
    });

    expect(result.content).not.toContain('data:image');
    expect(
      result.warnings.some((warning) => warning.includes('Caracteres'))
    ).toBe(true);
  });

  it('genera HTML seguro para la vista previa', () => {
    const html = renderReceiptPreviewHtml(
      '{center}{b}Hola <cliente>{/b}{/center}{br}{left}{s}Total $10{/s}{/left}'
    );

    expect(html).toContain('<strong>');
    expect(html).toContain('&lt;cliente&gt;');
    expect(html).toContain('text-align:center');
    expect(html).toContain('text-align:left');
  });

  it('valida la plantilla antes de guardarla', () => {
    const template = defaultReceiptTemplate();

    expect(receiptTemplateSchema.safeParse(template).success).toBe(true);
    expect(
      receiptTemplateSchema.safeParse({ ...template, blocks: [] }).success
    ).toBe(false);
  });
});
