# Especificación de los módulos financieros de Emprendemos

## Reglas acordadas
- No se permite efectivo.
- La integración actual de Mercado Pago permanece en modo de prueba. La restricción técnica del checkout a transferencia bancaria exclusivamente debe validarse/configurarse con el proveedor; no se debe anunciar como aplicada hasta comprobarla.
- Comisión fija: $15.00 MXN por pedido entregado.
- El administrador genera los cortes manualmente, cuando lo considere conveniente.
- Las liquidaciones se realizan por transferencia bancaria fuera de la aplicación; el administrador registra la referencia en el sistema.
- El administrador puede suspender o reactivar clientes con registro del motivo.

## Flujo financiero
1. El cliente crea un pedido.
2. El pedido solo pasa a pagado cuando el servidor verifica el estado acreditado consultando Mercado Pago.
3. Al confirmar la entrega, el sistema crea:
   - `seller_earning`: subtotal menos $15.00.
   - `platform_commission`: $15.00.
   - `driver_earning`: `DELIVERY_PAY_CENTS`, solo si la tarifa está configurada.
4. El administrador genera un corte. Se incluyen únicamente movimientos disponibles de vendedores y repartidores.
5. Los movimientos quedan bloqueados dentro del corte.
6. El administrador registra la transferencia por beneficiario y su referencia. Al registrar el pago, el movimiento queda liquidado.
7. Un movimiento liquidado o incluido en un corte no puede volver a liquidarse en otro.

## Endpoints añadidos
- `GET /api/my-finances` — panel de ganancias del vendedor o repartidor.
- `GET /api/operator/finance` — saldos, comisiones y cortes.
- `POST /api/operator/finance/cuts` — crear corte manual.
- `POST /api/operator/finance/cuts/:cutId/pay/:userId` — registrar transferencia de un beneficiario.
- `POST /api/operator/customer/:id/access` — suspender/reactivar cliente con motivo.

## Tablas añadidas
- `financial_ledger`
- `financial_cuts`
- `financial_cut_items`
- `customer_account_events`
- `payment_records`

Las tablas se crean al iniciar el servidor, sin borrar datos previos.

## Limitaciones explícitas
- Mercado Pago sigue siendo de prueba; este paquete no habilita cobros de producción.
- El registro de referencia de transferencia no envía dinero al banco.
- La tarifa de reparto requiere configurar `DELIVERY_PAY_CENTS` en Railway.
- El sistema no ejecuta reembolsos automáticos ni conciliación bancaria.
- El corte captura saldos existentes al momento de generarse; las nuevas ganancias entran en cortes posteriores.
