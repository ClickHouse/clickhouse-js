import type {
  DataFormat,
  InsertValues,
  JSONHandling,
  ValuesEncoder,
} from "../common/index";
import { encodeJSON, isSupportedRawFormat } from "../common/index";
import Stream from "stream";
import { isStream, mapStream } from "./stream";

export class NodeValuesEncoder implements ValuesEncoder<Stream.Readable> {
  private readonly json: JSONHandling;

  constructor(customJSONConfig: JSONHandling) {
    this.json = customJSONConfig;
  }

  encodeValues<T>(
    values: InsertValues<Stream.Readable, T>,
    format: DataFormat,
  ): string | Stream.Readable {
    if (isStream(values)) {
      // TSV/CSV/CustomSeparated formats don't require additional serialization
      if (!values.readableObjectMode) {
        return values;
      }
      // JSON* formats streams
      return Stream.pipeline(
        values,
        mapStream((value) => encodeJSON(value, format, this.json.stringify)),
        pipelineCb,
      );
    }
    // JSON* arrays
    if (Array.isArray(values)) {
      return values
        .map((value) => encodeJSON(value, format, this.json.stringify))
        .join("");
    }
    // JSON & JSONObjectEachRow format input
    if (typeof values === "object") {
      return encodeJSON(values, format, this.json.stringify);
    }
    throw new Error(
      `Cannot encode values of type ${typeof values} with ${format} format`,
    );
  }

  validateInsertValues<T>(
    values: InsertValues<Stream.Readable, T>,
    format: DataFormat,
  ): void {
    if (
      !Array.isArray(values) &&
      !isStream(values) &&
      typeof values !== "object"
    ) {
      throw new Error(
        'Insert expected "values" to be an array, a stream of values or a JSON object, ' +
          `got: ${typeof values}`,
      );
    }

    if (isStream(values)) {
      if (isSupportedRawFormat(format)) {
        if (values.readableObjectMode) {
          throw new Error(
            `Insert for ${format} expected Readable Stream with disabled object mode.`,
          );
        }
      } else if (!values.readableObjectMode) {
        throw new Error(
          `Insert for ${format} expected Readable Stream with enabled object mode.`,
        );
      }
    }
  }
}

function pipelineCb(): void {
  // `Stream.pipeline` must have a callback. Do not log the error here: the
  // connection already logs the failed insert (see `NodeBaseConnection.insert`
  // in node_base_connection.ts), and insert() rejects.
}
