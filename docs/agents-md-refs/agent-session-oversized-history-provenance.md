# Procedencia en historial sobredimensionado

Un marcador de historial sobredimensionado no prueba por sí solo quién envió el contenido. Las rutas cubiertas son:

- Cuando el lector tiene el elemento completo, el marcador conserva `typedBy` si cabe en el presupuesto del marco. Si no cabe, usa `typedByOmitted` y conserva en `originalBytes` el tamaño del elemento serializado cuando se conoce. Si ya llegó recortado sin tamaño original, omite el campo.
- Cuando el grupo persistido se reconstruye desde su envoltura sin leer el cuerpo, el marcador usa `typedByOmitted` para indicar que la procedencia no está disponible. `originalBytes` refleja el tamaño del JSON del elemento almacenado medido por SQLite; la ruta no interpreta ese cuerpo y también admite registros históricos cuyo contenido no puede decodificarse.
- Cuando un elemento completo debe ajustarse a un marco acotado, se conserva `typedBy` si cabe; de otro modo se indica su omisión. Las demás referencias de procedencia no forman parte de ese marcador. Al reaplicar el marcador se conservan la procedencia disponible, su omisión y el tamaño original conocido.

`typedByOmitted` en una envoltura significa que la autoría es desconocida, no que el elemento original tuviera necesariamente ese campo. Un consumidor que deba designar o autorizar a una persona debe rechazar la designación si carece de evidencia suficiente de autoría; no debe inferirla del marcador. Esta descripción cubre las rutas anteriores, no todos los lectores históricos. La persistencia de metadatos de autoría separados requiere una propuesta independiente; este cambio no modifica el almacenamiento.
