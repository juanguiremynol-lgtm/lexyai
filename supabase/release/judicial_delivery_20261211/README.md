# Entrega incremental judicial

Las tareas se instalan una vez por organización en Lovable Cloud tras validar la versión de las funciones. Sustituir __ORG__ por el UUID autorizado. El planificador usa UTC. Los controles diarios usan America/Bogota. Los tres archivos contienen el trabajo ejecutable entre delimitadores $work$. Para revisar una instalación existente comparar cron.job.command con ese contenido e instalar por nombre solo si la revisión está autorizada. No agregar otra programación al mismo trabajo.

* acts.sql programa recuperaciones acotadas por fallos de transporte.
* samai.sql consume una página guardada por vez con recibos e identidad del inventario.
* pubs.sql reintenta las entregas de publicaciones pendientes por revisión y las de estados SAMAI desde el origen almacenado.

El lector de Cloud requiere el registro judicial_delta activo antes de conciliar la base inicial. Consultar la marca por organización, expediente, radicado y proveedor. Conservar revisión 0 cuando el inventario esté tomado después de instalar los disparadores, para que las carreras produzcan repetición idempotente. Nunca copiar el máximo de Cloud a modo de acuse. Solo habilitar delta_verified_v1 con huellas concordantes de identidad y fechas y sin filas sin identificar o duplicadas. Una marca delta_scope_v1 sin verificación puede incorporar hallazgos positivos sin acreditar ausencia de novedades. Los artículos indicados explícitamente no desplazan la revisión diaria.

Una lectura parcial, una fuente sin observación completa del día, un salto o una retirada conservan la incidencia. Los documentos pendientes requieren una incorporación independiente por la cola de anexos. Las fuentes nuevas requieren inicialización. En fuentes auditadas con brechas se usa verified=false, mode=pending_history y signature=pending para recibir cambios sin certificar el histórico. Las tutelas exigen comprobaciones independientes para los dos proveedores. El registro de cambios no sustituye la comprobación periódica en el sitio de origen.

Para revertir solo el validador de planillas desplegar process-estado-attachments-queue con sus dependencias de 9b4f51b311d8d2156a78ef6f82e5dd81a524e0fb. Las copias retenidas conservan su propia huella y su ruta por asociación.

Para detener los reintentos retirar por nombre únicamente vigilancia-entrega-actuaciones-v1, vigilancia-entrega-samai-v1 y vigilancia-entrega-estados-v1 mediante cron.unschedule. Para revertir los lectores desplegar sync-by-work-item y sync-publicaciones-by-work-item con sus dependencias de dcbee06a75cb0cc1d48b9b2cc41d34f2ccb1b3ff. Conservar recibos, revisiones, filas y originales para conciliación. La reversión de entrega no modifica el recolector ni elimina evidencia.

test_delivery.py ejecuta pruebas con PostgreSQL local aislado y sustitutos de los servicios externos. Los extractores en audit son para comprobación inicial o de incidencias delimitadas. No se programan para las lecturas diarias.
