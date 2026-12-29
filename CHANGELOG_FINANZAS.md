# Cambios de esta entrega

- Módulo financiero inicial con libro de movimientos SQLite.
- Comisión fija de $15.00 MXN al confirmar una entrega.
- Ganancias disponibles, en corte y liquidadas para vendedores y repartidores.
- Cortes manuales iniciados por el administrador, sin horario automático.
- Registro de referencia bancaria por beneficiario al confirmar una liquidación.
- Administración de clientes: listado, suspensión y reactivación con motivo e historial.
- Se bloquean pedidos y acciones de pago/entrega para cuentas de cliente suspendidas.
- Se conserva Mercado Pago en el modo de prueba que ya existía.
- Se quitó de la interfaz del pedido la opción de simular un pago cuando Mercado Pago no está configurado.
- Se sincroniza el estado de liquidación de repartidores con el historial de entregas cuando el administrador registra la transferencia.

## Staging: panel y sesión
- Panel de cuenta al inicio; restauración desde /api/me y actualización al regresar a la pestaña.
- Sesión de 30 días renovable con actividad; cierre de sesión explícito conservado.
- API sin caché; DATA_DIR o RAILWAY_VOLUME_MOUNT_PATH para almacenamiento persistente.
- Mercado Pago sin cambios. Verificar en Railway que el volumen existente esté montado en /data y DATA_DIR=/data. No crear un volumen nuevo ni borrar la base existente. Hacer copia de seguridad antes del despliegue.
- Validación local: sintaxis JavaScript; pendiente prueba funcional en Staging.


## Transición a producción: reinicio financiero único
- La variable `RESET_TEST_FINANCES_ONCE=true` autoriza el archivo y reinicio de los acumulados de prueba, exclusivamente en producción.
- Se conserva la comisión actual de $15 por unidad y la tarifa del repartidor para las operaciones futuras.
- Respaldo privado en el volumen; archivo contable de datos anteriores; pedidos de prueba fuera de los paneles activos.
- No se eliminan las cuentas ni los productos. El reinicio queda registrado y no se repite.
- Ver instrucciones y comprobaciones en `INSTRUCCIONES_REINICIO_FINANCIERO.md`.


## Corrección de transición a producción
- Se eliminó el bloqueo de arranque causado por registros históricos en `mp_live_orders`.
- Todos los pedidos anteriores se archivan y sus movimientos financieros se trasladan a tablas históricas; esto incluye el pago propio de prueba confirmado por el administrador.
- Se conservan las referencias de pago para auditoría. No se ejecutan reembolsos ni se borran registros remotos de Mercado Pago.
