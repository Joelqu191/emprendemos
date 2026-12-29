# Emprendemos — iniciar operación con dinero real

Este ZIP mantiene las reglas vigentes (comisión de $15 MXN por producto vendido y pago al repartidor de $25 MXN por entrega por defecto). La limpieza pone en cero **los acumulados previos**, no las tarifas futuras.

## Antes de desplegar

1. Detén temporalmente el ingreso de pedidos, pagos y cortes. Haz la transición antes de aceptar la primera venta real.
2. Verifica en el panel de Mercado Pago que los cobros anteriores fueron exclusivamente pruebas, incluso si hubo registros locales etiquetados como live. Revisa/cierra enlaces de prueba pendientes en Mercado Pago; el reinicio local no cancela cobros remotos ni hace reembolsos.
3. Haz una copia de seguridad del volumen existente de Railway. Conserva el volumen, la base SQLite y los archivos privados. No montes otro volumen vacío. No uses la limpieza anterior de cuentas de prueba porque no es necesaria.
4. Descomprime este ZIP y copia el contenido de la carpeta `emprendemos-main` a la raíz del repositorio de GitHub. Conserva `public/`, `tests/` y el nuevo archivo `reset-test-finances.js` junto a `server.js`. Confirma el commit de la rama conectada al servicio de producción. Coordina los cambios de variables y el despliegue para evitar recibir ventas durante la transición.

## Railway: servicio de producción, no staging

En Variables del servicio, usa las siguientes variables antes del primer arranque del código nuevo:

| Variable | Valor |
| --- | --- |
| `RESET_TEST_FINANCES_ONCE` | `true` |
| `PAYMENTS_MODE` | `production` |
| `MERCADOPAGO_TEST_MODE` | `false` |

Mantén el montaje y `DATA_DIR` actuales (normalmente `/data`), tus credenciales privadas del administrador y la tarifa vigente `DELIVERY_PAY_CENTS` (2500 para $25). Para cobrar realmente, el token y secreto de webhook de Mercado Pago deben ser los de producción correctamente configurados. No subas credenciales ni bases de datos a GitHub.

Si el arranque registra `FINANCE_RESET_BLOCKED` por existir registros en `mp_live_orders`, el reinicio se detiene sin borrar saldos. Comprueba las operaciones en Mercado Pago; **solo si confirmas que absolutamente todas fueron pruebas**, añade `RESET_CONFIRM_LIVE_RECORDS_ARE_TEST=true` y vuelve a desplegar. Si hubo dinero real previo, no autorices ese reinicio; se necesita una separación por operación.

## Qué ocurre al arrancar

- Se crea una copia consistente de SQLite en `private-finance-backups/` dentro del volumen.
- En una transacción se archivan los registros de ganancias, comisiones, cortes, sus movimientos y liquidaciones de repartidores. Las tablas operativas quedan vacías, por lo que los importes disponibles, en corte, liquidados y comisiones acumuladas empiezan en $0.00.
- Los pedidos previos se marcan como archivados; los no finalizados quedan cancelados localmente. Se ocultan de los paneles habituales para que no generen nuevas comisiones. Se conservan los detalles y las referencias de pago en SQLite. Se descartan las notificaciones de pedidos de prueba aún pendientes.
- Las cuentas, autorizaciones, productos, datos bancarios, verificaciones, sesiones, calificaciones y demás datos no financieros permanecen. Los datos bancarios cifrados y archivos privados se mantienen en su volumen.
- Los datos financieros previos quedan en las tablas `launch_test_archive_*` (además del respaldo); los archivos de comprobantes previos no se borran.
- La marca `production_financial_reset_v1` en `app_migrations` impide repetir la limpieza sobre la misma base de datos aun si la variable queda activada.

## Confirmación

1. Busca `FINANCE_RESET_APPLIED` en los logs de Railway. Si se reinicia después, puede aparecer `FINANCE_RESET_ALREADY_APPLIED`.
2. Abre el centro financiero del administrador y las ganancias de un vendedor y un repartidor: verifica $0.00 y ausencia de cortes anteriores.
3. Retira `RESET_TEST_FINANCES_ONCE` y, si la usaste, `RESET_CONFIRM_LIVE_RECORDS_ARE_TEST` de Railway para evitar autorizaciones accidentales en una base diferente.
4. Confirma que el checkout y webhook de Mercado Pago funcionan en producción. Comprueba el primer pago real contra la acreditación en Mercado Pago, la entrega y los importes del libro financiero.

**Importante:** este paquete no ha sido desplegado en tu Railway ni probado con pagos reales. No cambia la tarifa de comisión ni realiza transferencias, reembolsos o conciliación con bancos; tampoco certifica la configuración de Mercado Pago. No restaures la copia antigua sobre una base que ya tiene ventas reales.

## Validación local

- `npm run check` — sintaxis de servidor, migración y aplicación web.
- `npm run test:reset` — prueba del reinicio con SQLite temporal, sin tocar la base real. Usa better-sqlite3 si está instalado; si no, necesita Node 22.13+ para el motor SQLite integrado.

