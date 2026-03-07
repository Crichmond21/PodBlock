"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.RestHandler = void 0;
var RestHandler = (function () {
    function RestHandler() {
        this.handlers = [];
    }
    RestHandler.prototype.register = function (handler) {
        this.handlers.push(handler);
    };
    RestHandler.prototype.handle = function (request, queryParams, requestBody) {
        console.log('Handling request');
        var apiHandler = this.handlers.find(function (handler) { return handler.method === request.method && handler.path === request.path; });
        if (!apiHandler) {
            return {
                statusCode: 400,
                body: "Unsupported api call: ".concat(request.method, " ").concat(request.path)
            };
        }
        return apiHandler.handle(queryParams, requestBody);
    };
    return RestHandler;
}());
exports.RestHandler = RestHandler;
//# sourceMappingURL=restHandler.js.map