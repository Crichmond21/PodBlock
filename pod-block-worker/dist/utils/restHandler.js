"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.RestHandler = void 0;
class RestHandler {
    constructor() {
        this.handlers = [];
    }
    register(handler) {
        this.handlers.push(handler);
    }
    handle(request, queryParams, requestBody) {
        console.log('Handling request');
        const apiHandler = this.handlers.find(handler => handler.method === request.method && handler.path === request.path);
        if (!apiHandler) {
            return {
                statusCode: 400,
                body: `Unsupported api call: ${request.method} ${request.path}`
            };
        }
        return apiHandler.handle(queryParams, requestBody);
    }
}
exports.RestHandler = RestHandler;
//# sourceMappingURL=restHandler.js.map