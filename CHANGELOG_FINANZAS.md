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
