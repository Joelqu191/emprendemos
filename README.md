# Emprendemos 🌮

Prototipo funcional de mercado local de comida para teléfono o computadora. Incluye cuentas de clientes, vendedores, repartidores y operación; catálogo, pedidos, seguimiento, verificación de repartidores y un módulo financiero inicial.

## Iniciar

1. Instalar Node.js 20 o posterior.
2. En la carpeta del proyecto: `npm install`
3. Ejecutar: `npm start`
4. Abrir `http://localhost:3000`.

Para Railway, subir todos los archivos a un repositorio GitHub (la carpeta `public` debe permanecer como carpeta), conectar el repositorio y montar un Volume en `/data`. Configurar `DATA_DIR=/data` y `NODE_ENV=production`.

## Base de datos

SQLite mediante `better-sqlite3`. La base de datos se crea automáticamente en `${DATA_DIR}/emprendemos.sqlite`. Las nuevas tablas financieras se crean de forma aditiva al iniciar; no se eliminan las tablas existentes.

## Cuentas y operación

- **Cliente:** se registra con nombre, correo y contraseña; explora productos, crea pedidos, consulta sus pedidos y confirma la recepción.
- **Vendedor:** administra productos y pedidos de su negocio.
- **Repartidor:** registra motocicleta y documentos, requiere aprobación humana para aceptar entregas.
- **Operación:** se crea una cuenta si `OPERATOR_EMAIL` y `OPERATOR_PASSWORD` (mínimo 12 caracteres) están configurados en variables privadas. No publicar ni compartir estas credenciales.

## Pagos: estado real de esta versión

- Se conserva el flujo de órdenes de Mercado Pago existente en **modo de prueba**. El código requiere `MERCADOPAGO_ACCESS_TOKEN`, `MERCADOPAGO_TEST_MODE=true`, `MERCADOPAGO_WEBHOOK_SECRET` y `PAYMENTS_MODE` distinto de `production`.
- El webhook verifica firma y el servidor consulta la orden a Mercado Pago antes de marcarla pagada.
- Esta versión **no está habilitada para cobrar dinero real**. La integración de Mercado Pago encontrada en el repositorio está restringida a pruebas. `PAYMENTS_MODE=production` deshabilita ese flujo; no convierte la integración a producción.
- No se maneja efectivo. El checkout existente se conserva en modo de prueba. Este paquete no garantiza todavía que Mercado Pago limite el checkout exclusivamente a transferencia bancaria; esa restricción debe configurarse y validarse con la cuenta y los medios de pago habilitados por el titular antes de publicar.
- Antes de operar con dinero real se requiere completar la integración de producción, reembolsos, conciliación, políticas de disputa y pruebas con las credenciales de producción del titular.

## Módulo financiero añadido

- Comisión de plataforma fija: **$15.00 MXN por pedido entregado**.
- Se registra la ganancia neta del vendedor como subtotal de productos menos $15.00.
- El sistema exige un subtotal mayor a $15.00 para evitar un saldo negativo del vendedor.
- Los ingresos y pagos se registran en `financial_ledger`.
- El administrador puede generar un corte cuando lo considere conveniente.
- Los cortes incluyen ganancias disponibles de vendedores y repartidores que tengan tarifa de entrega configurada.
- El administrador registra cada transferencia de liquidación con su referencia. El registro no envía la transferencia al banco.
- Los paneles de vendedor y repartidor muestran importes disponibles, en corte y liquidados.
- La tarifa del repartidor sigue dependiendo de `DELIVERY_PAY_CENTS` (centavos MXN). Si no está configurada, la entrega queda marcada como pendiente de configuración y no se crea una ganancia liquidable para el repartidor.
- El libro de movimientos y los cortes se crean de forma aditiva; un movimiento incluido en un corte no puede volver a incluirse en otro.

## Administración de clientes

El panel de operación ahora lista también clientes. El administrador puede suspender o reactivar una cuenta. Para suspender se requiere un motivo de al menos 10 caracteres. Las acciones quedan registradas en `customer_account_events`; la suspensión bloquea la creación de pedidos y las acciones de pago/entrega, sin borrar el historial.

## Variables de entorno relevantes

- `DATA_DIR=/data`
- `NODE_ENV=production`
- `OPERATOR_EMAIL`
- `OPERATOR_PASSWORD`
- `DELIVERY_PAY_CENTS` (pago por entrega, en centavos)
- `MERCADOPAGO_ACCESS_TOKEN` (solo credenciales de prueba en esta versión)
- `MERCADOPAGO_TEST_MODE=true`
- `MERCADOPAGO_WEBHOOK_SECRET`
- `PAYMENTS_MODE=demo` para el entorno de demostración

## Pendientes antes de operar con dinero real

Completar y auditar: pagos reales de producción con Mercado Pago, reembolsos y contracargos, liquidación bancaria automatizada o conciliación de transferencias, facturación e impuestos, políticas de cancelación y apelación, protección CSRF, verificación de correo, controles antifraude, copias de seguridad y pruebas de carga. Los importes de ganancias son registros internos; **el administrador debe realizar la transferencia bancaria fuera de la aplicación y registrar su referencia**.

El proyecto debe desplegarse como un servicio independiente, con su propio volumen y base de datos.
