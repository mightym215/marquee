/**
 * An Agentforce action: lets an agent look up movies through the Marquee GraphQL API.
 *
 * Why GraphQL here: the agent only needs four facts per movie, so the query asks for
 * exactly those four and nothing else. The director is a nested detail field that the
 * Marquee server only fetches because this query selects it.
 *
 * The callout needs a Remote Site Setting for https://marquee-rdgp.onrender.com.
 */
public with sharing class MarqueeMovieSearch {

    public class Request {
        @InvocableVariable(
            label='Search text'
            description='A movie title, or part of one, to search for. Example: Arrival'
            required=true
        )
        public String searchText;
    }

    public class Result {
        @InvocableVariable(
            label='Movies'
            description='The matching movies, one per line, each with its year, director, and rating out of 10.'
        )
        public String movies;

        @InvocableVariable(label='Count' description='How many movies are listed.')
        public Integer count;
    }

    @TestVisible
    private static final String ENDPOINT = 'https://marquee-rdgp.onrender.com/api/graphql';

    // $text is a GraphQL variable. The search text travels separately from the query,
    // so nothing a user types can change what the query does.
    private static final String QUERY =
        'query Find($text: String!) { search(query: $text) { movies { title year rating director } } }';

    private static final Integer MAX_MOVIES = 5;

    @InvocableMethod(
        label='Find Movies'
        description='Searches for movies by title and returns the year, director, and rating of each match. Use this when someone asks about a movie or wants to find one by name.'
        callout=true
    )
    public static List<Result> findMovies(List<Request> requests) {
        // Invocable methods always receive a list, so one result goes back per request, in order.
        List<Result> results = new List<Result>();
        for (Request req : requests) {
            results.add(search(req == null ? null : req.searchText));
        }
        return results;
    }

    private static Result search(String searchText) {
        if (String.isBlank(searchText)) {
            return message('Ask for a movie by its title.');
        }

        HttpRequest req = new HttpRequest();
        req.setEndpoint(ENDPOINT);
        req.setMethod('POST');
        req.setHeader('Content-Type', 'application/json');
        // The demo server sleeps when idle and can take a while to wake up.
        req.setTimeout(120000);
        req.setBody(JSON.serialize(new Map<String, Object>{
            'query' => QUERY,
            'variables' => new Map<String, Object>{ 'text' => searchText.trim().left(200) }
        }));

        HttpResponse res;
        try {
            res = new Http().send(req);
        } catch (CalloutException e) {
            return message('The movie service did not respond. Try again in a minute.');
        }
        if (res.getStatusCode() != 200) {
            return message('The movie service returned an error (' + res.getStatusCode() + ').');
        }

        List<Object> found;
        try {
            Map<String, Object> body = (Map<String, Object>) JSON.deserializeUntyped(res.getBody());
            Map<String, Object> data = (Map<String, Object>) body.get('data');
            Map<String, Object> searchNode = data == null ? null : (Map<String, Object>) data.get('search');
            found = searchNode == null ? null : (List<Object>) searchNode.get('movies');
        } catch (Exception e) {
            found = null;
        }
        if (found == null) {
            return message('The movie service could not run that search.');
        }

        List<String> lines = new List<String>();
        for (Object item : found) {
            if (lines.size() == MAX_MOVIES) {
                break;
            }
            lines.add(toLine((Map<String, Object>) item));
        }
        if (lines.isEmpty()) {
            return message('No movies matched "' + searchText.trim() + '".');
        }

        Result out = new Result();
        out.count = lines.size();
        out.movies = String.join(lines, '\n');
        return out;
    }

    /**
     * One movie as one line. GraphQL can return part of an answer: if a nested field
     * fails, that field comes back null and the rest is still good, so year and
     * director are both treated as optional.
     */
    private static String toLine(Map<String, Object> movie) {
        String line = String.valueOf(movie.get('title'));
        if (movie.get('year') != null) {
            line += ' (' + String.valueOf(movie.get('year')) + ')';
        }
        if (movie.get('director') != null) {
            line += ', directed by ' + String.valueOf(movie.get('director'));
        }
        if (movie.get('rating') != null) {
            line += ', rated ' + String.valueOf(movie.get('rating')) + '/10';
        }
        return line;
    }

    private static Result message(String text) {
        Result out = new Result();
        out.count = 0;
        out.movies = text;
        return out;
    }
}
