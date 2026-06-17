// ── Module Definition ─────────────────────────────────────────────────────────
var app = angular.module('sqlBrowserApp', ['ngRoute']);

// ── Routes ────────────────────────────────────────────────────────────────────
app.config(['$routeProvider', function ($routeProvider) {
  $routeProvider
    .when('/login', {
      templateUrl: 'views/login.html',
      controller:  'LoginController'
    })
    .when('/connect', {
      templateUrl: 'views/connect.html',
      controller:  'ConnectController'
    })
    .when('/browser', {
      templateUrl: 'views/browser.html',
      controller:  'BrowserController'
    })
    .otherwise({ redirectTo: '/login' });
}]);

// ── HTTP Interceptor ──────────────────────────────────────────────────────────
// Attaches Authorization header and X-Session-Id to every outgoing request.
// Handles 401 globally by redirecting to /login.
app.factory('httpInterceptor', ['$injector', '$q', function ($injector, $q) {
  return {
    request: function (config) {
      var authService = $injector.get('authService');
      var dbService   = $injector.get('dbService');
      var token       = authService.getToken();
      var sessionId   = dbService.getSessionId();

      if (token)     config.headers['Authorization']  = 'Bearer ' + token;
      if (sessionId) config.headers['X-Session-Id']   = sessionId;

      return config;
    },

    responseError: function (response) {
      if (response.status === 401) {
        var authService = $injector.get('authService');
        var $location   = $injector.get('$location');
        authService.logout();
        $location.path('/login');
      }
      return $q.reject(response);
    }
  };
}]);

app.config(['$httpProvider', function ($httpProvider) {
  $httpProvider.interceptors.push('httpInterceptor');
}]);

// ── Global Theme State (app-wide) ───────────────────────────────────────────
app.run(['$rootScope', function ($rootScope) {
  function applyTheme(mode) {
    var normalized = (mode === 'light') ? 'light' : 'dark';
    $rootScope.themeMode = normalized;
    document.documentElement.classList.remove('theme-light', 'theme-dark');
    document.documentElement.classList.add('theme-' + normalized);
    localStorage.setItem('sqlbr_theme', normalized);
  }

  $rootScope.toggleTheme = function () {
    applyTheme($rootScope.themeMode === 'dark' ? 'light' : 'dark');
  };

  applyTheme(localStorage.getItem('sqlbr_theme') || 'dark');
}]);
