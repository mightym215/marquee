/**
 * Tests never call the real server. Apex blocks real callouts in tests, so each one
 * installs a fake that answers the way Marquee would.
 */
@IsTest
private class MarqueeMovieSearchTest {

    private static HttpRequest lastRequest;
    private static Integer calloutCount = 0;

    private class FakeMarquee implements HttpCalloutMock {
        private Integer statusCode;
        private String body;

        public FakeMarquee(Integer statusCode, String body) {
            this.statusCode = statusCode;
            this.body = body;
        }

        public HttpResponse respond(HttpRequest req) {
            lastRequest = req;
            calloutCount++;
            HttpResponse res = new HttpResponse();
            res.setStatusCode(statusCode);
            res.setHeader('Content-Type', 'application/json');
            res.setBody(body);
            return res;
        }
    }

    private class DeadMarquee implements HttpCalloutMock {
        public HttpResponse respond(HttpRequest req) {
            CalloutException e = new CalloutException();
            e.setMessage('Read timed out');
            throw e;
        }
    }

    private static String movie(String title, String year, String rating, String director) {
        return '{"title":"' + title + '","year":' + year + ',"rating":' + rating + ',"director":' +
            (director == null ? 'null' : '"' + director + '"') + '}';
    }

    private static String searchBody(List<String> movies) {
        return '{"data":{"search":{"movies":[' + String.join(movies, ',') + ']}}}';
    }

    private static MarqueeMovieSearch.Result run(String searchText) {
        MarqueeMovieSearch.Request req = new MarqueeMovieSearch.Request();
        req.searchText = searchText;
        return MarqueeMovieSearch.findMovies(new List<MarqueeMovieSearch.Request>{ req })[0];
    }

    @IsTest
    static void returnsEachMatchOnOneLine() {
        Test.setMock(HttpCalloutMock.class, new FakeMarquee(200, searchBody(new List<String>{
            movie('Arrival', '2016', '7.6', 'Denis Villeneuve'),
            movie('The Arrival', '1996', '6', 'David Twohy')
        })));

        Test.startTest();
        MarqueeMovieSearch.Result found = run('  arrival ');
        Test.stopTest();

        Assert.areEqual(2, found.count);
        Assert.areEqual(
            'Arrival (2016), directed by Denis Villeneuve, rated 7.6/10\n' +
            'The Arrival (1996), directed by David Twohy, rated 6/10',
            found.movies
        );
    }

    @IsTest
    static void sendsTheSearchTextAsAGraphqlVariable() {
        Test.setMock(HttpCalloutMock.class, new FakeMarquee(200, searchBody(new List<String>())));

        Test.startTest();
        run('  say "hi" } { genres ');
        Test.stopTest();

        Assert.areEqual('POST', lastRequest.getMethod());
        Assert.areEqual(MarqueeMovieSearch.ENDPOINT, lastRequest.getEndpoint());
        Map<String, Object> sent = (Map<String, Object>) JSON.deserializeUntyped(lastRequest.getBody());
        String query = (String) sent.get('query');
        Map<String, Object> variables = (Map<String, Object>) sent.get('variables');
        // The text is trimmed and carried as data. It never becomes part of the query itself.
        Assert.areEqual('say "hi" } { genres', variables.get('text'));
        Assert.isFalse(query.contains('genres'), 'User text must not be spliced into the query');
        Assert.isTrue(query.contains('$text'), 'The query should reference the variable');
    }

    @IsTest
    static void listsAtMostFiveMovies() {
        List<String> many = new List<String>();
        for (Integer i = 1; i <= 8; i++) {
            many.add(movie('Movie ' + i, '2000', '7', 'Someone'));
        }
        Test.setMock(HttpCalloutMock.class, new FakeMarquee(200, searchBody(many)));

        Test.startTest();
        MarqueeMovieSearch.Result found = run('movie');
        Test.stopTest();

        Assert.areEqual(5, found.count);
        Assert.isTrue(found.movies.contains('Movie 5'));
        Assert.isFalse(found.movies.contains('Movie 6'));
    }

    @IsTest
    static void keepsGoodDataWhenANestedFieldFailed() {
        // What GraphQL sends when one director lookup fails: an errors array, and null in that one spot.
        String body = '{"errors":[{"message":"TMDB is having trouble. Try again in a moment."}],' +
            '"data":{"search":{"movies":[' + movie('Solaris', 'null', '7.9', null) + ']}}}';
        Test.setMock(HttpCalloutMock.class, new FakeMarquee(200, body));

        Test.startTest();
        MarqueeMovieSearch.Result found = run('solaris');
        Test.stopTest();

        Assert.areEqual(1, found.count);
        Assert.areEqual('Solaris, rated 7.9/10', found.movies);
    }

    @IsTest
    static void saysSoWhenNothingMatches() {
        Test.setMock(HttpCalloutMock.class, new FakeMarquee(200, searchBody(new List<String>())));

        Test.startTest();
        MarqueeMovieSearch.Result found = run('zzzz');
        Test.stopTest();

        Assert.areEqual(0, found.count);
        Assert.areEqual('No movies matched "zzzz".', found.movies);
    }

    @IsTest
    static void explainsServerErrors() {
        Test.setMock(HttpCalloutMock.class, new FakeMarquee(429, '{"errors":[{"message":"Too many requests."}]}'));

        Test.startTest();
        MarqueeMovieSearch.Result found = run('arrival');
        Test.stopTest();

        Assert.areEqual(0, found.count);
        Assert.areEqual('The movie service returned an error (429).', found.movies);
    }

    @IsTest
    static void survivesAnAnswerItCannotRead() {
        Test.setMock(HttpCalloutMock.class, new FakeMarquee(200, '<html>waking up</html>'));
        Test.startTest();
        MarqueeMovieSearch.Result notJson = run('arrival');
        Test.stopTest();
        Assert.areEqual('The movie service could not run that search.', notJson.movies);

        Test.setMock(HttpCalloutMock.class, new FakeMarquee(200, '{"data":null}'));
        Assert.areEqual('The movie service could not run that search.', run('arrival').movies);
    }

    @IsTest
    static void survivesATimeout() {
        Test.setMock(HttpCalloutMock.class, new DeadMarquee());

        Test.startTest();
        MarqueeMovieSearch.Result found = run('arrival');
        Test.stopTest();

        Assert.areEqual(0, found.count);
        Assert.areEqual('The movie service did not respond. Try again in a minute.', found.movies);
    }

    @IsTest
    static void skipsTheCalloutForBlankText() {
        Test.setMock(HttpCalloutMock.class, new FakeMarquee(200, searchBody(new List<String>())));

        Test.startTest();
        MarqueeMovieSearch.Result blank = run('   ');
        List<MarqueeMovieSearch.Result> missing =
            MarqueeMovieSearch.findMovies(new List<MarqueeMovieSearch.Request>{ null });
        Test.stopTest();

        Assert.areEqual('Ask for a movie by its title.', blank.movies);
        Assert.areEqual('Ask for a movie by its title.', missing[0].movies);
        Assert.areEqual(0, calloutCount, 'Blank text should not reach the server');
    }

    @IsTest
    static void answersEveryRequestInOrder() {
        Test.setMock(HttpCalloutMock.class, new FakeMarquee(200, searchBody(new List<String>{
            movie('Heat', '1995', '7.9', 'Michael Mann')
        })));
        MarqueeMovieSearch.Request heat = new MarqueeMovieSearch.Request();
        heat.searchText = 'heat';
        MarqueeMovieSearch.Request empty = new MarqueeMovieSearch.Request();
        empty.searchText = '';

        Test.startTest();
        List<MarqueeMovieSearch.Result> results =
            MarqueeMovieSearch.findMovies(new List<MarqueeMovieSearch.Request>{ heat, empty });
        Test.stopTest();

        Assert.areEqual(2, results.size());
        Assert.areEqual(1, results[0].count);
        Assert.areEqual(0, results[1].count);
        Assert.areEqual(1, calloutCount);
    }
}
