# Cotejo de inventarios judiciales

Los dos SELECT comparan actuaciones y publicaciones ya guardadas en Andrómeda y Google Cloud. El programa identifica diferencias por asunto y fuente. No llama a los portales, no modifica datos y no agenda tareas.

## Uso

Se requiere Node.js 20 o posterior. Ejecutar `node --test audit.test.mjs` para probar la generación de consultas y el comparador sin conectarse a servicios.

1. En Lovable Cloud ejecutar `app.sql` tras sustituir `__ORG__` por el UUID de la organización autorizada. Guardar la lista JSON de filas o el objeto con la propiedad `rows` en `app.json`. El contador `scope_total` permite detectar una exportación truncada.
2. Ejecutar `node audit.mjs cloud app.json` para generar un único SELECT limitado a los pares de radicado y proveedor de la organización. Ejecutarlo en la base de Google Cloud y guardar el array JSON resultante en `cloud.json`.
3. Ejecutar `node audit.mjs compare app.json cloud.json`. Los campos en parejas muestran primero Andrómeda y luego Cloud. La salida incluye los totales por canal y las excepciones por asunto. El código de salida es 0 si coinciden los inventarios comparables, 2 si hay excepciones y 1 si falla la validación o la ejecución.

Con conexiones de solo lectura ya configuradas mediante servicios de PostgreSQL se puede automatizar el mismo cotejo. Definir `ORG_ID`, `APP_SERVICE` y `CLOUD_SERVICE` en el entorno. Usar un directorio privado nuevo por cada corte. El ejemplo funciona en Bash desde esta carpeta.

```bash
set -euo pipefail
umask 077
export PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=30000 -c timezone=UTC'
dir=$(mktemp -d)
node audit.mjs app | psql -XqAt -v ON_ERROR_STOP=1 "service=$APP_SERVICE" > "$dir/app.json"
node audit.mjs cloud "$dir/app.json" | psql -XqAt -v ON_ERROR_STOP=1 "service=$CLOUD_SERVICE" > "$dir/cloud.json"
node audit.mjs compare "$dir/app.json" "$dir/cloud.json"
```

Tratar las huellas y exportaciones como datos privados. Mantenerlas fuera del repositorio. Registrar la hora de cada corte y repetir el cotejo si las fuentes cambiaron entre lecturas.

## Cómo interpretar los resultados

Se incluyen los asuntos judiciales activos con vigilancia, scraping e inscripción habilitados para la fuente. Cada tutela se evalúa por canal. La clave `wi` identifica la ficha y `k` el radicado de forma seudónima.

| Canal | Identidad y fechas comparadas |
| --- | --- |
| c | CPNU por proceso y consecutivo o ID de registro, con fecha de actuación y de registro |
| s | SAMAI por índice sin ceros iniciales, con fecha de actuación y de registro |
| e | Estado SAMAI por ID de origen, con fecha de providencia y fijación cuando esté acreditada |
| p | Publicaciones Procesales por artículo y fecha explícita de publicación en el portal |

El cotejo usa SHA-256 sobre conjuntos ordenados de claves y de claves con fechas. Los recuentos por sí solos no permiten declarar coincidencia. Se distinguen referencias sin identificar, conjuntos vacíos, lecturas restringidas, fechas contradictorias y asociaciones pendientes. Varias filas de Publicaciones pueden provenir de documentos distintos de un mismo artículo.

La coincidencia se refiere a las claves y fechas almacenadas. La verificación del texto, de los PDF, de la cobertura de hoy y del histórico requiere evidencias adicionales. Antes de corregir una diferencia, revisar los registros originales, el despacho y la instancia. El cotejo por sí solo no autoriza archivar datos.
