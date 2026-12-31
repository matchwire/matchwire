import { schemaRows } from "@/lib/schema-contracts";

export function SchemaReference() {
  return (
    <ul className="wrap-anywhere">
      {schemaRows().map(({ name, major, id, path }) => (
        <li key={id}>
          {name} v{major}{" "}
          <a className="inline-block max-w-full align-top" href={path}>
            {id}
          </a>
        </li>
      ))}
    </ul>
  );
}
