import {
    ScimError,
    InvalidScimPatch,
    InvalidScimPatchOp,
    NoPathInScimPatchOp,
    InvalidScimPatchRequest,
    NoTarget,
    RemoveValueNestedArrayNotSupported,
    RemoveValueNotArray,
    InvalidScimRemoveValue,
    FilterOnEmptyArray,
    FilterArrayTargetNotFound,
    InvalidRemoveOpPath
} from './errors/scimErrors';
import {
    ScimPatchSchema,
    ScimId,
    ScimSchema,
    ScimPatchOperation,
    ScimPatchRemoveOperation,
    ScimPatchAddReplaceOperation,
    ScimPatch,
    ScimResource,
    ScimMeta,
    NavigateOptions,
    FilterWithQueryOptions,
    ScimPatchOptions,
} from './types/types';
import {parse, filter} from 'scim2-parse-filter';
import deepEqual = require('fast-deep-equal');

/*
 * Export types
 */
export {
    ScimPatchSchema,
    ScimId,
    ScimSchema,
    ScimPatchOperation,
    ScimPatchRemoveOperation,
    ScimPatchAddReplaceOperation,
    ScimPatch,
    ScimResource,
    ScimMeta,
    ScimError,
    InvalidScimPatch,
    InvalidScimPatchOp,
    NoPathInScimPatchOp,
    InvalidScimPatchRequest,
    NoTarget,
    RemoveValueNestedArrayNotSupported,
    RemoveValueNotArray,
    InvalidScimRemoveValue
};
/*
 * This file implement the SCIM PATCH specification.
 * RFC : https://tools.ietf.org/html/rfc7644#section-3.5.2
 * It allow to apply some patch on an existing SCIM resource.
 */
// Regex to check if this is search into array request.
const IS_ARRAY_SEARCH = /(\[|\])/;
const LINE_TERMINATOR = /[\n\r\u2028\u2029]/;
const WORD_CHARACTER = /\w/;
// Path of each key of a patch value, filled while an operation is applied.
type ResolvedKeys = Map<string, string[]>;
// Valid patch operation, value needs to be in lowercase here.
const AUTHORIZED_OPERATION = ['remove', 'add', 'replace'];

const CORE_SCHEMA_USER = 'urn:ietf:params:scim:schemas:core:2.0:User';
const CORE_SCHEMA_GROUP = 'urn:ietf:params:scim:schemas:core:2.0:Group';
// Keys that would let a patch reach Object.prototype (prototype pollution, GHSA-9m6g-wc8r-q59c).
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MONO_VALUED_SEARCH_ERROR = 'Impossible to search on a mono valued attribute.';
// Default of the maxCopiedEntries option, see ValueCopier.
const DEFAULT_MAX_COPIED_ENTRIES = 1_000;

export const PATCH_OPERATION_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';
/*
 * PatchBodyValidation validate if the request body of the SCIM Patch is valid.
 * If the body is not valid the function throw an error.
 * @param body data from the patch request.
 * @throws {InvalidScimPatchRequest} if one operation is not valid.
 * @throws {NoPathInScimPatchOp} if one operation is a remove with no path.
 */
export function patchBodyValidation(body: ScimPatch): void {
    if (!body.schemas || !body.schemas.includes(PATCH_OPERATION_SCHEMA))
        throw new InvalidScimPatchRequest('Missing schemas.');

    if (!Array.isArray(body.Operations))
        throw new InvalidScimPatchRequest('Operations should be an array.');

    if (!body.Operations || body.Operations.length <= 0)
        throw new InvalidScimPatchRequest('Missing operations.');

    body.Operations.forEach(validatePatchOperation);
}

/*
 * This method apply patch operations on a SCIM Resource.
 * @param scimResource The initial resource
 * @param patchOperations An array of SCIM patch operations we want to apply on the scimResource object.
 * @param options Options to customize some behaviour of scimPatch
 * @return the scimResource patched.
 * @throws {InvalidScimPatchOp} if the patch could not happen.
 */
export function scimPatch<T extends ScimResource>(scimResource: T, patchOperations: Array<ScimPatchOperation>,
                                                  options: ScimPatchOptions = {mutateDocument: true, treatMissingAsAdd: true}): T {
    if (!options.mutateDocument) {
        // Deeply clone the object.
        // https://jsperf.com/deep-copy-vs-json-stringify-json-parse/25 (recursiveDeepCopy)
        scimResource = JSON.parse(JSON.stringify(scimResource));
    }

    const copier = new ValueCopier(options.maxCopiedEntries);
    return patchOperations.reduce((patchedResource, patch) => {
        switch (patch.op) {
            case 'remove':
            case 'Remove':
                return applyRemoveOperation(patchedResource, patch);
            case 'add':
            case 'Add':
            case 'replace':
            case 'Replace':
                return applyAddOrReplaceOperation(patchedResource, patch, copier, !!options.treatMissingAsAdd);
            default:
                throw new InvalidScimPatchRequest(`Operator is invalid for SCIM patch request. ${patch}`);
        }
    }, scimResource);
}

/*
 * validateOperation is validating that the SCIM Patch Operation follow the RFC.
 * If not, the function throw an Error.
 * @param operation The SCIM operation we want to check.
 * @throws {InvalidScimPatchRequest} if the operation is not valid.
 * @throws {NoPathInScimPatchOp} if the operation is a remove with no path.
 */
function validatePatchOperation(operation: ScimPatchOperation): void {
    if (typeof operation.op !== 'string' || !isValidOperation(operation.op))
        throw new InvalidScimPatchRequest(`Invalid op "${operation.op}" in the request.`);

    if (operation.op.toLowerCase() === 'remove' && !operation.path)
        throw new NoPathInScimPatchOp();

    if (isAddOperation(operation.op) && !('value' in operation))
        throw new InvalidScimPatchRequest(`The operation ${operation.op} MUST contain a "value" member whose content specifies the value to be added`);

    if (operation.path && typeof operation.path !== 'string')
        throw new InvalidScimPatchRequest('Path is supposed to be a string');
}

function resolvePaths(path: string): string[] {
    const uriIndex = path.lastIndexOf(':');

    let paths: string[];
    if (uriIndex < 0) {
        // No schema prefix - this is a core schema path
        paths = splitOnPeriods(path);
    } else {
        const schemaUri = path.substring(0, uriIndex);
        paths = splitOnPeriods(path.substring(uriIndex + 1));
        switch (schemaUri) {
            case CORE_SCHEMA_GROUP:
            case CORE_SCHEMA_USER:
                // Ignore core schema URIs in paths.  These are allowed but not part of object keys
                break;
            default:
                // Assume any other provided schema URI is an extension
                paths.unshift(schemaUri);
                break;
        }
    }

    // Reject keys that would walk into Object.prototype (prototype pollution, GHSA-9m6g-wc8r-q59c).
    for (const segment of paths) {
        // An array-search segment ("emails[primary eq true]") carries its attribute name in front of
        // the filter, so "__proto__[primary eq true]" must be rejected like "__proto__"
        // (GHSA-33jh-378v-h6r8).
        rejectDangerousKey(parseArraySearch(segment)?.attrName ?? segment);
    }
    return paths;
}

/**
 * Split a path on its periods, except those followed by a closing quote (a quote with no word
 * character after it) before the next "]": they belong to a filter value (ex: emails[value eq "a.b"]).
 * It reads the path once, from the end, because a regex lookahead would rescan the rest of the path
 * for each period (GHSA-96r2-7q6v-2593).
 * @param path the path to split, without its schema URI.
 * @return the segments of the path.
 */
function splitOnPeriods(path: string): string[] {
    const segments: string[] = [];
    let end = path.length;
    let beforeClosingQuote = false;
    for (let i = path.length - 1; i >= 0; i--) {
        const char = path[i];
        if (char === ']') {
            beforeClosingQuote = false;
        } else if (char === '"' && !WORD_CHARACTER.test(path.charAt(i + 1))) {
            beforeClosingQuote = true;
        } else if (char === '.' && !beforeClosingQuote) {
            segments.push(path.substring(i + 1, end));
            end = i;
        }
    }
    segments.push(path.substring(0, end));
    return segments.reverse();
}

/**
 * Extract the attribute name and the filter of an array search (ex: emails[primary eq true]).
 * The filter starts at the last "[" that leaves at least one character on each side. This is not a
 * regex because finding that bracket by backtracking is quadratic (GHSA-96r2-7q6v-2593).
 * @param segment the path segment to parse.
 * @return the attribute name and the filter, or undefined if the segment is not an array search.
 */
function parseArraySearch(segment: string): { attrName: string, valuePath: string } | undefined {
    const bracketIndex = segment.lastIndexOf('[', segment.length - 3);
    // Line terminators have always been rejected here, keep it that way. Up to scim2-parse-filter 0.3.0,
    // parse() also took exponential time on an unclosed quote followed by newlines (GHSA-c52g-qv5r-cmjv).
    if (bracketIndex < 1 || !segment.endsWith(']') || LINE_TERMINATOR.test(segment))
        return undefined;

    return { attrName: segment.substring(0, bracketIndex), valuePath: segment.slice(bracketIndex + 1, -1) };
}

function applyRemoveOperation<T extends ScimResource>(scimResource: T, patch: ScimPatchRemoveOperation): T {
    // We manipulate the object directly without knowing his property, that's why we use any.
    let resources_scoped: Record<string, any>[];
    validatePatchOperation(patch);

    // Path is supposed to be set, there are a validation in the validateOperation function.
    const paths = resolvePaths(patch.path);

    try {
        resources_scoped = navigate(scimResource, paths, {isRemoveOp: true});
    } catch (error) {
        if (error instanceof InvalidRemoveOpPath) {
            return scimResource;
        }
        // Do not surface FilterOnEmptyArray: it carries the parent resource in `.schema`.
        throwWithoutAttachedSchema(error);
    }

    // Dealing with the last element of the path.
    const lastSubPath = paths[paths.length - 1];

    if (!IS_ARRAY_SEARCH.test(lastSubPath)) {
        // This is a mono valued property
        for (const resource of resources_scoped) {
            const key = resolveKey(resource, lastSubPath);
            if (!patch.value) {
                // No value in the remove operation, we delete it.
                delete resource[key];
            } else {
                // Value in the remove operation, we remove the children by value.
                resource[key] = removeWithPatchValue(resource[key], patch.value);
            }
        }
        return scimResource;
    }
    for (const resource of resources_scoped) {

        // The last element is an Array request.
        let attrName: string;
        let valuePath: string;
        let array: Array<any>;
        try {
            ({attrName, valuePath, array} = extractArray(lastSubPath, resource));
        } catch (error) {
            throwWithoutAttachedSchema(error);
        }

        // We keep only items who don't match the query if supplied.
        resource[attrName] = filterWithQuery<any>(array, valuePath, {excludeIfMatchFilter: true});

        // If the complex multi-valued attribute has no remaining records, the attribute SHALL be considered unassigned.
        if (resource[attrName].length === 0)
            delete resource[attrName];
    }

    return scimResource;
}


function applyAddOrReplaceOperation<T extends ScimResource>(scimResource: T, patch: ScimPatchAddReplaceOperation,
                                                            copier: ValueCopier, treatMissingAsAdd: boolean): T {
    // We manipulate the object directly without knowing his property, that's why we use any.
    // let resource: Record<string, any> = scimResource;
    let resources_scoped: Record<string, any>[];
    validatePatchOperation(patch);

    // The same value can be applied to many items, so each of its keys is parsed once per operation.
    const resolvedKeys: ResolvedKeys = new Map();

    if (!patch.path)
        return addOrReplaceAttribute(scimResource, patch, resolvedKeys, copier);

    // We navigate till the second to last of the path.
    const paths = resolvePaths(patch.path);
    const lastSubPath = paths[paths.length - 1];

    try {
        resources_scoped = navigate(scimResource, paths, {copier});
    } catch(e) {
        if (e instanceof FilterOnEmptyArray || e instanceof FilterArrayTargetNotFound) {
            const resource: Record<string, any> = e.schema;
            // check issue https://github.com/thomaspoignant/scim-patch/issues/42 to see why we should add this
            const parsedPath = parseValuePath(e.valuePath);
            if (isAddOperation(patch.op) &&
              "compValue" in parsedPath &&
              parsedPath.compValue !== undefined &&
              parsedPath.op === "eq"
            ) {
                // FilterOnEmptyArray is raised for any non-array attribute, not only a missing one.
                // Only a missing (nullish) attribute may be created as a new multi-valued attribute;
                // an existing single-valued attribute cannot be targeted by a value filter and must
                // not be spread or overwritten (GHSA-33jh-378v-h6r8). Throw a fresh error rather
                // than `e`, which carries the parent object in `e.schema`.
                const existing = resource[e.attrName];
                if (existing != null && !Array.isArray(existing)) {
                    throw new InvalidScimPatchOp(MONO_VALUED_SEARCH_ERROR);
                }
                rejectDangerousKey(parsedPath.attrPath);
                const result: any = {};
                result[parsedPath.attrPath] = parsedPath.compValue;
                result[lastSubPath] = addOrReplaceAttribute(undefined, patch, resolvedKeys, copier, true);
                resource[e.attrName] = [...(existing ?? []), result];
                return scimResource;
            } else if (
              treatMissingAsAdd &&
              isReplaceOperation(patch.op) &&
              "compValue" in parsedPath &&
              parsedPath.compValue !== undefined &&
              parsedPath.op === "eq"
            ) {
              // If the target location path specifies an attribute that does not
              // exist, the service provider SHALL treat the operation as an "add".
              return applyAddOrReplaceOperation(
                scimResource,
                { ...patch, op: "add" },
                copier,
                false
              );
            }
            throw new NoTarget(patch.path);
        }
        throw e;
    }
    if (!IS_ARRAY_SEARCH.test(lastSubPath)) {
        for (const resource of resources_scoped) {
            const key = resolveKey(resource, lastSubPath);
            resource[key] = addOrReplaceAttribute(resource[key], patch, resolvedKeys, copier);
        }
        return scimResource;   
    }

    

    // The last element is an Array request.
    for (const resource of resources_scoped) {
        
        let valuePath: string;
        let array: Array<any>;
        try {
            ({valuePath, array} = extractArray(lastSubPath, resource));
        } catch (error) {
            throwWithoutAttachedSchema(error);
        }

        // Get the list of items who are successful for the search query.
        const matchFilter = filterWithQuery<any>(array, valuePath);

        // If the target location is a multi-valued attribute for which a value selection filter ("valuePath") has been
        // supplied and no record match was made, the service provider SHALL indicate failure by returning HTTP status
        // code 400 and a "scimType" error code of "noTarget".
        if (isReplaceOperation(patch.op) && matchFilter.length === 0) {
            throw new NoTarget(patch.path);
        }
        for (let i = 0; i < array.length; i++) {
            // We are sure to find at least one index because matchFilter comes from array.
            if(matchFilter.includes(array[i])){
                // An element is a primitive value or an object (RFC 7643 section 2.4), "remove" is the way to delete it.
                if (patch.value === null)
                    throw new InvalidScimPatchOp(`The elements of a multi-valued attribute can't be null (${patch.path}).`);
                array[i] = addOrReplaceAttribute(array[i], patch, resolvedKeys, copier);
            }
        }
    }

    return scimResource;
}

/**
 * extractArray extract the valuePath (ex: email[primary eq true]) of a subPath
 * @param subPath The key we want to extract.
 * @param schema The object which is supposed to contains the array.
 * @return an array with the array name and the filter path.
 */
function extractArray(subPath: string, schema: any): ScimSearchQuery {
    // We extract the key of the table and what is inside [].
    const arraySearch = parseArraySearch(subPath);
    if (!arraySearch)
        throw new InvalidScimPatchOp(`This part of the path ${subPath} is invalid for SCIM patch request.`);

    const { attrName, valuePath } = arraySearch;
    // Use-site denylist: resolvePaths already rejects these, but extractArray is what
    // actually indexes the resource (GHSA-33jh-378v-h6r8). Keep both in sync.
    rejectDangerousKey(attrName);
    const element = schema[attrName];

    if (!Array.isArray(element))
        throw new FilterOnEmptyArray(MONO_VALUED_SEARCH_ERROR, attrName, valuePath);

    return new ScimSearchQuery(attrName, valuePath, element);
}

/**
 * navigate allow to get the sub object who want to edit with the patch operation.
 * @param inputSchema the initial ScimResource
 * @param paths an Array who contains the path of the sub object
 * @param options options used while calling navigate, with a copier to count the containers created under several elements
 * @return the parent object of the element we want to edit
 */
function navigate(inputSchema: any, paths: string[], options: NavigateOptions & {copier?: ValueCopier} = {}): Record<string, unknown>[] {
    let schemas: any[] = [inputSchema];
    for (let i = 0; i < paths.length - 1; i++) {
        const subPath = paths[i];

        // We check if the element is an array with query (ex: emails[primary eq true).
        if (IS_ARRAY_SEARCH.test(subPath)) {           
            schemas = schemas.flatMap((schema)=>{ 
                try {
                    const {attrName, valuePath, array} = extractArray(subPath, schema);
                    // Get the item who is successful for the search query.
                    const matchFilter = filterWithQuery<any>(array, valuePath);
                    if (matchFilter.length === 0) {
                        throw new FilterArrayTargetNotFound('A matching array entry was not found using the supplied filter.', attrName, valuePath, schema);
                    }
                    return matchFilter;
                } catch (error) {
                    /*
                        FIXME In some edge cases, not fully compliant with SCIM, this can prematurely throw en error
                        For example if we have a structure with multiValued complex
                        attribute inside of a multiValued complex attribute, in
                        this case this throw even if only a "branch" of the search fail.
                    */
                    if(error instanceof FilterOnEmptyArray){
                        error.schema = schema;
                    }
                    throw error;
                }
            });
        } else {
            const hasSeveralParents = schemas.length > 1;
            schemas = schemas.flatMap((schema)=>{
                // Only treat own properties as existing. Following inherited keys (e.g. toString)
                // would resolve to shared built-ins and allow prototype pollution
                // (GHSA-2mhw-wcx5-v3xj). For own keys we keep the original "||" semantics so a
                // falsy intermediate (e.g. a null attribute) is still replaced with a container.
                const existing = (schema != null && Object.prototype.hasOwnProperty.call(schema, subPath))
                    ? schema[subPath]
                    : undefined;
                if (!existing && options.isRemoveOp)
                    throw new InvalidRemoveOpPath();

                if (!existing && hasSeveralParents)
                    options.copier?.count(1);

                return existing || (schema[subPath] = {});
            });
        }

        // Every element scoped so far must be a complex attribute.
        // A multi-valued attribute without a filter (ex: emails.<subAttr>) is flattened by the
        // flatMap above into its elements, so an array of primitives becomes those primitives here
        // and is rejected. Only one level is flattened: an element that is still an array was nested
        // in another array, which SCIM does not allow, and is rejected too (GHSA-fv66-5545-ppgw).
        for (const schema of schemas) {
            if (!isComplexAttribute(schema)) {
                if (options.isRemoveOp)
                    throw new InvalidRemoveOpPath();
                throw new InvalidScimPatchOp(`Attribute "${subPath}" is not a complex attribute, it can't contain sub-attributes.`);
            }
        }
    }
    return schemas;
}

/**
 * Add or Replace a property in the ScimResource
 * @param property The property we want to replace
 * @param patch The patch operation
 * @param resolvedKeys The keys of the patch value already parsed for this operation
 * @param copier gives each element its own copy of the value
 * @param multiValuedPathFilter True if thi is a multivalued path filter query
 * @return the patched property
 */
function addOrReplaceAttribute(property: any, patch: ScimPatchAddReplaceOperation, resolvedKeys: ResolvedKeys, copier: ValueCopier,
                               multiValuedPathFilter?: boolean): any {
    copier.startWrite(patch);

    if (Array.isArray(property)) {
        if (Array.isArray(patch.value)) {
            // if we're adding an array, we need to remove duplicated values from existing array
            if (isAddOperation(patch.op)) {
                const valuesToAdd = patch.value.filter(item => !deepIncludes(property, item));
                return property.concat(copier.own(valuesToAdd));
            }
            // else this is a replace operation
            return copier.own(patch.value);
        }

        if(isReplaceOperation(patch.op)){
            // null unassigns the attribute, which is equivalent to an empty array (RFC 7643 section 2.5).
            if (patch.value === null)
                return [];
            return property.map( 
                (it) => addOrReplaceAttribute(it, patch, resolvedKeys, copier, multiValuedPathFilter)
            );
        }
        const a = property;
        if (!deepIncludes(a, patch.value))
            a.push(copier.own(patch.value));
        return a;
    }

    if (property !== null && typeof property === 'object') {
        return addOrReplaceObjectAttribute(property, patch, resolvedKeys, copier, multiValuedPathFilter);
    }

    // If the target location specifies a single-valued attribute, the existing value is replaced.
    return copier.own(patch.value);
}

/**
 * addOrReplaceObjectAttribute will add an attribute if it is an object
 * @param property The property we want to replace
 * @param patch The patch operation
 * @param resolvedKeys The keys of the patch value already parsed for this operation
 * @param copier gives each element its own copy of the value
 * @param multiValuedPathFilter True if thi is a multivalued path filter query
 */
function addOrReplaceObjectAttribute(property: any, patch: ScimPatchAddReplaceOperation, resolvedKeys: ResolvedKeys, copier: ValueCopier,
                                     multiValuedPathFilter?: boolean): any {
    if (patch.value === null || typeof patch.value !== 'object') {
        // Without a path the property is the resource itself, which only a set of attributes can patch.
        if (!patch.path || (isAddOperation(patch.op) && !multiValuedPathFilter))
            throw new InvalidScimPatchOp('Invalid patch query.');

        return patch.value;
    }

    // We add all the patch values to the property object.
    for (const [key, value] of Object.entries(patch.value)) {
        let keyPath = resolvedKeys.get(key);
        if (!keyPath) {
            keyPath = resolvePaths(key);
            resolvedKeys.set(key, keyPath);
        }
        assign(property, keyPath, copier.own(value), patch.op, copier);
    }
    return property;
}

/**
 * assign is taking an array of key and add the associated nested object.
 * @param obj the object where we should the key
 * @param keyPath an array which represent the path of the nested object
 * @param value value to assign
 * @param op patch operation
 * @param copier counts the containers created under several elements
 */
function assign(obj:any, keyPath:Array<string>, value:any, op: string, copier: ValueCopier) {
    const lastKeyIndex = keyPath.length-1;
    for (let i = 0; i < lastKeyIndex; ++ i) {
        const key = keyPath[i];
        // Use an own-property check ("in" walks the prototype chain) so an inherited key
        // (e.g. toString) is treated as missing and a fresh own container is created,
        // instead of descending into a shared built-in (GHSA-2mhw-wcx5-v3xj).
        // A null attribute is unassigned, so it is replaced with a container as well.
        const existing = Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
        obj = existing ?? (obj[key] = copier.own({}));
        if (!isComplexAttribute(obj))
            throw new InvalidScimPatchOp(`Attribute "${key}" is not a complex attribute, it can't contain sub-attributes.`);
    }

    // If the attribute is an array and the operation is "add",
    // then the value should be added to the array
    const attribute = obj[keyPath[lastKeyIndex]];
    if (isAddOperation(op) && Array.isArray(attribute)) {
        // If the value is also an array, append all values of the array to the attribute
        if (Array.isArray(value)) {
            obj[keyPath[lastKeyIndex]] = [...attribute, ...value];
            return;
        }

        // If value is not an array, simply append it as a whole to end of attribute
        obj[keyPath[lastKeyIndex]] = [...attribute, value];
        return;
    }
    obj[keyPath[lastKeyIndex]] = value;
}

/**
 * Only a complex attribute can contain sub-attributes. Writing one to a primitive throws a raw TypeError,
 * and writing one to an array can set its `length` and block the event loop (GHSA-fv66-5545-ppgw).
 */
function isComplexAttribute(value: any): boolean {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function rejectDangerousKey(key: string): void {
    if (DANGEROUS_KEYS.has(key)) {
        throw new InvalidScimPatchOp(`Forbidden key in patch path: ${key}`);
    }
}

/**
 * Attribute names are case insensitive (RFC 7643 §2.1, RFC 7644 §3.10): return the existing own key
 * of obj matching key regardless of case, or key itself when none exists. An exact match wins.
 * The resolved key is checked against the denylist, since JSON.parse creates "__proto__" as an own
 * key that "__PROTO__" would otherwise resolve to (GHSA-9m6g-wc8r-q59c).
 */
function resolveKey(obj: any, key: string): string {
    if (obj === null || typeof obj !== 'object' || Object.prototype.hasOwnProperty.call(obj, key))
        return key;
    const lowerKey = key.toLowerCase();
    const resolved = Object.keys(obj).find(k => k.toLowerCase() === lowerKey) ?? key;
    rejectDangerousKey(resolved);
    return resolved;
}

/**
 * Re-throw FilterOnEmptyArray as a fresh InvalidScimPatchOp so callers do not
 * receive the parent resource attached as `error.schema`.
 */
function throwWithoutAttachedSchema(error: unknown): never {
    if (error instanceof FilterOnEmptyArray) {
        throw new InvalidScimPatchOp(MONO_VALUED_SEARCH_ERROR);
    }
    throw error;
}

/**
 * Parse a value filter (ex: primary eq true) and surface a malformed filter as a ScimError,
 * as filterWithQuery() already does.
 * @param valuePath the value filter to parse.
 * @return the parsed filter.
 */
function parseValuePath(valuePath: string): ReturnType<typeof parse> {
    try {
        return parse(valuePath);
    } catch (error) {
        throw new InvalidScimPatchOp(`${error}`);
    }
}

/**
 * Return the items in the array who match the filter.
 * @param arr the collection where we are searching.
 * @param querySearch the search request.
 * @param options options used while calling filterWithQuery
 * @return an array who contains the search results.
 */
function filterWithQuery<T>(arr: Array<T>, querySearch: string,
                            options: FilterWithQueryOptions = ({} as FilterWithQueryOptions)): Array<T> {
    try {
        const f = filter(parse(querySearch));
        return arr.filter(e => options.excludeIfMatchFilter ? !f(e) : f(e));
    } catch (error) {
        throw new InvalidScimPatchOp(`${error}`);
    }
}

/**
 * Return the array without items supplied in .
 * @param arr the collection where we are searching.
 * @param itemsToRemove array with items to remove from original.
 * @return an array which contains the search results.
 */
function removeWithPatchValue<T>(arr: Array<T>, itemsToRemove: Array<T> | Record<string, any> | string | number): T[] {
    if (!Array.isArray(arr))
        throw new RemoveValueNotArray();

    // patch value is a single item, we remove from the array all the similar items.
    if (!Array.isArray(itemsToRemove))
        return arr.filter(item => !deepEqual(itemsToRemove, item));

    // Sometimes the patch value is an array (this is how it works with one-login, ex: [{"test":true}])
    // We iterate on all the values in the array to delete them all.
    itemsToRemove.forEach(toRemove => {
       if (Array.isArray(toRemove))
           throw new RemoveValueNestedArrayNotSupported();

       arr = arr.filter(item => !deepEqual(toRemove, item));
    });

    return arr;
}

/**
 * deepIncludes has similar behaviour as Array.prototype.includes,
 * just that instead of === for equality check, it uses deepEqual library
 * @param array the array on which inclusion check has to be performed
 * @param item the item whose inclusion has to be checked
 * @returns true if the item is present, else false
 */
function deepIncludes(array: any[], item: any): boolean {
    return array.some(el => deepEqual(item, el));
}

function isValidOperation(operation: string): boolean {
    return AUTHORIZED_OPERATION.includes(operation.toLowerCase());
}

/**
 * isAddOperation check if the operation is an ADD
 * @param operation the name of the SCIM Patch operation
 * @return true if this is an add operation
 */
function isAddOperation(operation: string): boolean {
    return operation !== undefined && operation.toLowerCase() === 'add';
}

/**
 * isReplaceOperation check if the operation is an REPLACE
 * @param operation the name of the SCIM Patch operation
 * @return true if this is a replace operation
 */
function isReplaceOperation(operation: string): boolean {
    return operation !== undefined && operation.toLowerCase() === 'replace';
}

/**
 * An object or array written to several elements must be copied for each of them. If they shared it, changing one
 * would change the others, and each level of a path would multiply the number of elements to visit by its size:
 * less than 1 KB of operations could block the event loop or exhaust the memory.
 * The copies can grow just as fast, so one scimPatch() call can only copy maxCopiedEntries of them. The first
 * element gets the value itself and primitive values are not copied, so neither counts towards the limit.
 */
class ValueCopier {
    private patch?: ScimPatchAddReplaceOperation;
    private isCopying = false;
    private copiedEntries = 0;

    constructor(private readonly maxCopiedEntries: number = DEFAULT_MAX_COPIED_ENTRIES) {
    }

    /** To call before each write: only the first write of an operation can use the value itself. */
    startWrite(patch: ScimPatchAddReplaceOperation): void {
        this.isCopying = patch === this.patch;
        this.patch = patch;
    }

    /** Return the value to store for the current write. */
    own(value: any): any {
        return this.isCopying ? this.copy(value) : value;
    }

    // Not recursive, because a deeply nested value would overflow the stack when maxCopiedEntries is high.
    private copy(value: any): any {
        const root = [value];
        const containers: any[] = [root];
        for (const container of containers) {
            for (const key of Object.keys(container)) {
                const child = container[key];
                if (!Array.isArray(child) && !isPlainObject(child))
                    continue;
                this.count(1 + Object.keys(child).length);
                // Not {...child}: it compiles to Object.assign(), which would run the "__proto__" setter.
                container[key] = Array.isArray(child) ? [...child] : Object.fromEntries(Object.entries(child));
                containers.push(container[key]);
            }
        }
        return root[0];
    }

    count(entries: number): void {
        this.copiedEntries += entries;
        // Written this way so that NaN refuses every copy instead of removing the limit.
        if (!(this.copiedEntries <= this.maxCopiedEntries))
            throw new InvalidScimPatchOp('The operations copy a value to too many elements.');
    }
}

/**
 * Object literals, including those of another realm, but not dates or class instances.
 */
function isPlainObject(value: any): boolean {
    if (value === null || typeof value !== 'object')
        return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === null || Object.getPrototypeOf(prototype) === null;
}

class ScimSearchQuery {
    constructor(
      readonly attrName: string,
      readonly valuePath: string,
      readonly array: Array<any>
    ) {
    }
}
